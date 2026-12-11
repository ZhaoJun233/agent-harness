import asyncio
import os
from pathlib import Path

import pytest
from tests.lockbay_servers import workspace_lane
from tests.preview_test_helpers import init_git_repo, run_mock_upstream, sample_design_note_payload
from tests.worktree_fixtures import link_dir

from models.preview import DesignNoteResponse


@pytest.mark.parametrize("lane", ["python", "rust"])
async def test_capture_output_pointer_stays_outside_and_note_rolls_back(
    tmp_path: Path, lane: str
) -> None:
    repo, outside = tmp_path / "repo", tmp_path / "outside"
    await init_git_repo(repo)
    outside.mkdir()
    async with (
        run_mock_upstream() as upstream,
        workspace_lane(lane, repo, tmp_path / lane) as (c, _),
    ):
        if not (await c.get("preview/cdp-status")).json()["available"]:
            pytest.skip("No native browser on this host")
        captures = repo / ".harness/design-captures"
        await link_dir(captures, outside)
        req = {
            **sample_design_note_payload(),
            "page_url": upstream.origin + "/cdp-smoke",
            "include_screenshot": True,
        }
        reply = await c.post("preview/design-note", json=req, timeout=30)
        assert reply.status_code == 403 and list(outside.iterdir()) == []
        assert not list((repo / ".harness/design-notes").glob("*.md"))
        if os.name == "nt":
            captures.rmdir()
        else:
            captures.unlink()
        notes = repo / ".harness/design-notes"
        if notes.exists():
            notes.rmdir()
        await link_dir(repo / ".harness/design-notes", outside)
        reply = await c.post("preview/design-note", json=req, timeout=30)
        assert reply.status_code == 403 and list(outside.iterdir()) == []
        assert not list(captures.glob("*.png"))


@pytest.mark.parametrize("lane", ["python", "rust"])
async def test_note_does_not_write_through_linked_git_exclusion(tmp_path: Path, lane: str) -> None:
    repo = tmp_path / "repo"
    await init_git_repo(repo)
    async with workspace_lane(lane, repo, tmp_path / lane) as (c, _):
        external = tmp_path / "unrelated.txt"
        external.write_text("unchanged\n")
        exclude = repo / ".git/info/exclude"
        exclude.unlink(missing_ok=True)
        await asyncio.to_thread(os.link, external, exclude)
        reply = await c.post("preview/design-note", json=sample_design_note_payload())
        assert external.read_text() == "unchanged\n" and reply.status_code == 403
        assert not list((repo / ".harness/design-notes").glob("*.md"))


@pytest.mark.parametrize("lane", ["python", "rust"])
async def test_browser_subresource_only_reaches_selected_loopback_origin(
    tmp_path: Path, lane: str
) -> None:
    repo = tmp_path / "repo"
    await init_git_repo(repo)
    contacts: list[str] = []

    async def sink(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        try:
            line = await reader.readline()
            if line:
                contacts.append(line.decode("ascii", errors="replace"))
            writer.write(b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
            await writer.drain()
        finally:
            writer.close()

    async with await asyncio.start_server(sink, "127.0.0.1", 0) as other:
        port = other.sockets[0].getsockname()[1]

        async def page(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
            try:
                await reader.readuntil(b"\r\n\r\n")
                body = (
                    f"<html><body><img src='http://127.0.0.1:{port}/fixture-image'>"
                    "<script>console.error('page-ready')</script></body></html>"
                ).encode()
                writer.write(
                    b"HTTP/1.1 200 OK\r\nContent-Type: text/html\r\n"
                    + f"Content-Length: {len(body)}\r\nConnection: close\r\n\r\n".encode()
                    + body
                )
                await writer.drain()
            except (ConnectionError, asyncio.IncompleteReadError):
                pass
            finally:
                writer.close()

        async with (
            await asyncio.start_server(page, "127.0.0.1", 0) as up,
            workspace_lane(lane, repo, tmp_path / lane) as (c, _),
        ):
            if not (await c.get("preview/cdp-status")).json()["available"]:
                pytest.skip("No native browser on this host")
            url = f"http://127.0.0.1:{up.sockets[0].getsockname()[1]}/"
            reply = await c.post(
                "preview/design-note",
                json={**sample_design_note_payload(), "page_url": url, "include_cdp_logs": True},
                timeout=25,
            )
            note = DesignNoteResponse.model_validate(reply.json())
            assert note.capture_status == "captured"
            assert not contacts and any("page-ready" in s for s in note.cdp_console_errors)
            assert any("fixture-image" in s for s in note.cdp_network_errors)
