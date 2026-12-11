import asyncio
import os
import socket
import tempfile
from contextlib import AsyncExitStack
from pathlib import Path

import pytest
from tests.lockbay_servers import workspace_lane
from tests.preview_test_helpers import init_git_repo, is_port_open, sample_design_note_payload

from models.preview import DesignNoteResponse, PreviewSessionInfo


@pytest.mark.parametrize("lane", ["python", "rust"])
@pytest.mark.parametrize("close_workspace", [False, True], ids=["session", "workspace"])
async def test_retiring_capture_session_reaps_private_browser_and_releases_stream(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, lane: str, close_workspace: bool
) -> None:
    repo, private = tmp_path / "repo", tmp_path / "private-temp"
    await init_git_repo(repo)
    private.mkdir()
    for key in ("TMPDIR", "TMP", "TEMP"):
        monkeypatch.setenv(key, str(private))
    monkeypatch.setattr(tempfile, "tempdir", str(private))
    reached, release = asyncio.Event(), asyncio.Event()

    async def page(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        try:
            await reader.readuntil(b"\r\n\r\n")
            reached.set()
            await release.wait()
            writer.write(b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
            await writer.drain()
        except (ConnectionError, asyncio.IncompleteReadError):
            pass
        finally:
            writer.close()

    async with (
        await asyncio.start_server(page, "127.0.0.1", 0) as server,
        workspace_lane(lane, repo, tmp_path / lane) as (c, _),
        AsyncExitStack() as requests,
    ):
        if not (await c.get("preview/cdp-status")).json()["available"]:
            pytest.skip("No native browser on this host")
        port = server.sockets[0].getsockname()[1]
        sess = PreviewSessionInfo.model_validate(
            (
                await c.post("preview/sessions", json={"target_url": f"http://127.0.0.1:{port}"})
            ).json()
        )
        payload = {
            **sample_design_note_payload(),
            "session_id": sess.session_id,
            "page_url": sess.proxy_url,
            "include_screenshot": True,
        }
        first_request = (
            payload
            if not close_workspace
            else {
                **payload,
                "session_id": None,
                "page_url": sess.target_url,
            }
        )
        capture = asyncio.create_task(c.post("preview/design-note", json=first_request, timeout=25))
        try:
            await asyncio.wait_for(reached.wait(), 10)
            profiles = list(private.glob("*-cdp-*"))
            assert len(profiles) == 1
            devtools = int((profiles[0] / "DevToolsActivePort").read_text().splitlines()[0])
            assert await is_port_open(devtools)
            queued = asyncio.create_task(c.post("preview/design-note", json=payload, timeout=25))
            requests.push_async_callback(asyncio.gather, queued, return_exceptions=True)
            # Only the reservation is queried; no application data goes to DevTools.
            blocked = await c.post(
                "preview/sessions", json={"target_url": f"http://127.0.0.1:{devtools}/"}
            )
            assert blocked.status_code == 403
            assert not queued.done() and list(private.glob("*-cdp-*")) == profiles
            close = (
                str(c.base_url).rstrip("/")
                if close_workspace
                else f"preview/sessions/{sess.session_id}"
            )
            assert (await c.delete(close)).is_success
            assert not await is_port_open(devtools) and not profiles[0].exists()
            assert (await asyncio.wait_for(capture, 3)).status_code == 409
            assert (await asyncio.wait_for(queued, 3)).status_code == 409
            assert (
                not (repo / ".harness/design-captures").exists()
                and not (repo / ".harness/design-notes").exists()
            )
        finally:
            release.set()
            await asyncio.gather(capture, return_exceptions=True)


@pytest.mark.parametrize("lane", ["python", "rust"])
async def test_no_browser_returns_text_note_without_creating_capture_dir(
    tmp_path: Path, lane: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Isolated search paths preserve Git/Cargo and eliminate only browser discovery.
    import shutil

    from tests.lockbay_servers import daemon_binary

    repo = tmp_path / "repo"
    await init_git_repo(repo)
    await daemon_binary()
    if os.name != "nt":
        monkeypatch.setenv(
            "PATH",
            os.pathsep.join(
                str(Path(p).parent)
                for name in ("cargo", "git", "rustc")
                if (p := shutil.which(name))
            ),
        )
    else:
        for key in ("ProgramFiles", "ProgramFiles(x86)", "ProgramW6432", "LocalAppData"):
            monkeypatch.setenv(key, str(tmp_path / "no-browser"))
    async with workspace_lane(lane, repo, tmp_path / lane) as (c, _):
        if (await c.get("preview/cdp-status")).json()["available"]:
            pytest.skip("A browser is independently installed on this search path")
        with socket.socket() as port:
            port.bind(("127.0.0.1", 0))
            req = {
                **sample_design_note_payload(),
                "page_url": f"http://127.0.0.1:{port.getsockname()[1]}",
                "include_screenshot": True,
            }
            r = await c.post("preview/design-note", json=req)
            assert r.is_success
        note = DesignNoteResponse.model_validate(r.json())
        assert note.capture_status == "unavailable" and note.capture_warning
        assert (
            note.screenshot_rel_path is None
            and (repo / note.rel_path).is_file()
            and not (repo / ".harness/design-captures").exists()
        )
