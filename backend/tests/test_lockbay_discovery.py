"""Exercise all four host discovery operations through both real listeners."""

import asyncio
import os
import shutil
import socket
from collections.abc import AsyncGenerator
from contextlib import asynccontextmanager
from pathlib import Path
from types import MappingProxyType

import httpx
import pytest
from tests.lockbay_servers import daemon_binary, python_server, rust_server
from tests.worktree_fixtures import init_repo, link_dir

from core.open_workspaces_store import compute_workspace_id
from core.preview_security import COMMON_DEV_PORTS
from models.preview import CdpStatusResponse, PreviewPortsResponse
from models.requests import DirectoryBrowseResponse
from models.schemas import CliPresetStatus

UI = MappingProxyType({"X-Harness-Client": "desktop-ui"})


def _seed_folders(root: Path) -> None:
    for name in ("beta", "z-repo/.git", ".hidden", "$ignored", "Recovery"):
        (root / name).mkdir(parents=True)
    (root / "not-dir").write_text("file", encoding="utf-8")
    for n in range(504):
        (root / "many" / f"d{n:03}").mkdir(parents=True)
    (root / "many/zz-last/.git").mkdir(parents=True)


async def _browse(c: httpx.AsyncClient, root: Path) -> list[object]:
    endpoint = "/api/workspace/browse"
    output: list[object] = []
    for name in ("", "alias", "alias/..", "many"):
        res = await c.get(endpoint, params={"path": str(root / name)}, headers=UI)
        assert res.status_code == 200, res.text
        doc = DirectoryBrowseResponse.model_validate(res.json())
        assert Path(doc.current_path) == (root / name).resolve() and doc.drives
        if name == "many":
            assert [e.name for e in doc.entries] == ["zz-last", *(f"d{n:03}" for n in range(499))]
        elif not name:
            assert [e.name for e in doc.entries] == ["alias", "z-repo", "beta", "many"]
        output.append(res.json())
    for path, code in (
        ("//invalid/share", 400),
        ("bad\0path", 400),
        (str(root / "missing"), 404),
        (str(root / "not-dir"), 404),
    ):
        res = await c.get(endpoint, params={"path": path}, headers=UI)
        assert res.status_code == code, res.text
        output.append(res.json())
    home = await c.get(endpoint, headers=UI)
    assert DirectoryBrowseResponse.model_validate(home.json()).current_path == str(
        Path.home().resolve()
    )
    return output


async def _host_tools(
    c: httpx.AsyncClient, ws: str
) -> tuple[list[CliPresetStatus], CdpStatusResponse]:
    routes = ("/api/presets", ws + "/preview/cdp-status")
    presets = await c.get(routes[0], headers=UI)
    items = [CliPresetStatus.model_validate(p) for p in presets.json()]
    assert [p.preset_id.value for p in items] == ["claude", "codex", "gemini", "shell", "custom"]
    assert items[-1].available and items[-1].resolved_path is None
    browser = await c.get(routes[1], headers=UI)
    state = CdpStatusResponse.model_validate(browser.json())
    if state.available:
        assert state.executable_path and await asyncio.to_thread(
            Path(state.executable_path).is_file
        )
    for url in (*routes, "/api/workspace/browse", ws + "/preview/ports"):
        assert (await c.get(url)).status_code == 403
    for name in ("cdp-status", "ports"):
        res = await c.get(f"/api/workspaces/ws-missing/preview/{name}", headers=UI)
        assert res.status_code == 404 and res.json()["code"] == "NOT_FOUND"
    return items, state


async def test_browse_presets_and_cdp_status_compare_over_real_http(tmp_path: Path) -> None:
    repo, tree = tmp_path / "repo", tmp_path / "folders"
    await init_repo(repo)
    await asyncio.to_thread(_seed_folders, tree)
    linked_repo = tmp_path / "linked" / "external-repo"
    (linked_repo / ".git").mkdir(parents=True)
    await link_dir(tree / "alias", linked_repo)
    ws = f"/api/workspaces/{compute_workspace_id(repo)}"
    records: list[list[object]] = []
    for server in (
        python_server(repo, tmp_path / "py"),
        rust_server(await daemon_binary(), repo, tmp_path / "rs"),
    ):
        async with server as origin, httpx.AsyncClient(base_url=origin, trust_env=False) as c:
            records.append([*await _browse(c, tree), *await _host_tools(c, ws)])
    assert records[1] == records[0]


def _vacant_ports() -> list[int]:
    free: list[int] = []
    for port, _ in COMMON_DEV_PORTS:
        try:
            with socket.socket() as s:
                s.bind(("127.0.0.1", port))
                free.append(port)
        except OSError:
            continue
    return free


@asynccontextmanager
async def _read_only_listener(port: int) -> AsyncGenerator[asyncio.Queue[bytes]]:
    received: asyncio.Queue[bytes] = asyncio.Queue()

    async def accept(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        received.put_nowait(await reader.read(1))
        writer.close()
        await writer.wait_closed()

    async with await asyncio.start_server(accept, "127.0.0.1", port):
        yield received


async def test_preview_ports_use_fixed_loopback_candidates_and_omit_daemon(tmp_path: Path) -> None:
    repo = tmp_path / "repo"
    await init_repo(repo)
    free = await asyncio.to_thread(_vacant_ports)
    assert len(free) >= 2, "Two free documented dev ports are required to verify both listeners"
    api, fixture = free[:2]
    records: list[object] = []
    async with _read_only_listener(fixture) as received:
        servers = (
            python_server(repo, tmp_path / "p", api),
            rust_server(await daemon_binary(), repo, tmp_path / "r", api),
        )
        for server in servers:
            async with server as origin, httpx.AsyncClient(base_url=origin, trust_env=False) as c:
                res = await c.get(
                    f"/api/workspaces/{compute_workspace_id(repo)}/preview/ports", headers=UI
                )
                assert res.status_code == 200, res.text
                ports = PreviewPortsResponse.model_validate(res.json()).ports
                known = dict(COMMON_DEV_PORTS)
                assert all(
                    p.url == f"http://127.0.0.1:{p.port}" and p.label == known[p.port]
                    for p in ports
                )
                found = [p.port for p in ports]
                assert found == sorted(set(found)) and fixture in found and api not in found
                assert await asyncio.wait_for(received.get(), 3) == b""
                records.append(res.json())
    assert records[0] == records[1]


def _fixture_executable(directory: Path, name: str) -> Path:
    directory.mkdir(parents=True, exist_ok=True)
    p = directory / (name + (".EXE" if os.name == "nt" else ""))
    p.write_bytes(b"not an executable: discovery must never run me")
    p.chmod(0o700)
    return p


def _probe_env(mp: pytest.MonkeyPatch, base: Path) -> None:
    safe, cwd = base / "bin", base / "cwd"
    git = shutil.which("git")
    assert git is not None
    _fixture_executable(cwd, "codex")
    _fixture_executable(cwd / "relative", "codex")
    _fixture_executable(safe, "codex")
    mp.chdir(cwd)
    mp.setenv(
        "PATH", os.pathsep.join([".", str(cwd), "relative", str(safe), str(Path(git).parent)])
    )
    if os.name == "nt":
        # Windows derives the child's ProgramFiles from ProgramW6432 at process creation.
        for key in ("ProgramFiles", "ProgramFiles(x86)", "ProgramW6432", "LocalAppData"):
            mp.setenv(key, str(base / "empty"))
        mp.setenv("PATHEXT", ".EXE;.CMD;.BAT")
        (safe / "msedge.cmd").write_bytes(b"not executable")
        _fixture_executable(cwd, "msedge")
        _fixture_executable(safe, "chrome")
    else:
        _fixture_executable(safe, "google-chrome")


async def test_search_path_does_not_trust_current_or_relative_directories(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    binary = await daemon_binary()
    repo = tmp_path / "repo"
    await init_repo(repo)
    _probe_env(monkeypatch, tmp_path)
    ws = f"/api/workspaces/{compute_workspace_id(repo)}"
    records: list[tuple[list[CliPresetStatus], CdpStatusResponse]] = []
    for server in (python_server(repo, tmp_path / "p"), rust_server(binary, repo, tmp_path / "r")):
        async with server as origin, httpx.AsyncClient(base_url=origin, trust_env=False) as c:
            values = await _host_tools(c, ws)
            records.append(values)
            codex = values[0][1]
            assert codex.resolved_path and Path(codex.resolved_path).parent == tmp_path / "bin"
            if os.name == "nt":
                browser = values[1]
                assert browser.browser_name == "Google Chrome" and browser.executable_path
                assert Path(browser.executable_path).parent == tmp_path / "bin"
    assert records[0] == records[1]
