"""Milestone 4 复审加固回归测试：Tauri Origin、只读 cwd 回退、dev.py 与 Rust 防绕过正则。"""

from __future__ import annotations

import asyncio
import importlib.util
import json
import shutil
import sys
import sysconfig
from pathlib import Path
from types import ModuleType

import main as backend_main
import pytest
from httpx import Client
from starlette.testclient import TestClient
from starlette.websockets import WebSocketDisconnect
from tests.test_architecture_fe_rust import (
    RUST_FORBIDDEN_PATTERNS,
    RUST_STD_PROCESS_DISALLOWED_RE,
    assert_tauri_configs_valid,
)

REPO_ROOT = Path(__file__).resolve().parents[2]


def _load_script(name: str) -> ModuleType:
    script_path = REPO_ROOT / "scripts" / f"{name}.py"
    spec = importlib.util.spec_from_file_location(f"m4_hardening_{name}", script_path)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_tauri_origins_allowed_on_cors_and_ws(tmp_path: Path) -> None:
    app = backend_main.create_app(tmp_path)
    with TestClient(app) as client:
        for origin in ("http://tauri.localhost", "https://tauri.localhost", "tauri://localhost"):
            preflight = Client.options(
                client,
                "/api/workspaces",
                headers={
                    "Origin": origin,
                    "Access-Control-Request-Method": "GET",
                    "Access-Control-Request-Headers": "X-Harness-Client",
                },
            )
            assert preflight.status_code == 200
            assert preflight.headers.get("access-control-allow-origin") == origin
            with client.websocket_connect("/ws/events", headers={"origin": origin}) as ws:
                assert ws is not None
        for blocked in ("null", "https://evil.example"):
            try:
                with client.websocket_connect("/ws/events", headers={"origin": blocked}):
                    raise AssertionError(f"{blocked} origin must be rejected")
            except WebSocketDisconnect:
                pass


def test_resolve_initial_workspace_fallbacks(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    explicit = tmp_path / "explicit"
    assert backend_main.resolve_initial_workspace(str(explicit), tmp_path) == explicit
    assert backend_main.resolve_initial_workspace(None, tmp_path) == tmp_path

    fallback = tmp_path / "fallback_ws"

    def _unwritable(_path: Path) -> bool:
        return False

    def _fallback_ws() -> Path:
        return fallback

    monkeypatch.setattr(backend_main, "_is_dir_writable_sync", _unwritable)
    monkeypatch.setattr(backend_main, "_default_user_workspace", _fallback_ws)
    assert backend_main.resolve_initial_workspace(None, tmp_path / "readonly") == fallback


def test_build_sidecar_rejects_cross_os_triple() -> None:
    mod = _load_script("build_sidecar")
    mod.validate_target_triple_os("x86_64-pc-windows-msvc", "win32")
    mod.validate_target_triple_os("aarch64-apple-darwin", "darwin")
    mod.validate_target_triple_os("x86_64-unknown-linux-gnu", "linux")
    with pytest.raises(RuntimeError):
        mod.validate_target_triple_os("aarch64-apple-darwin", "win32")
    with pytest.raises(RuntimeError):
        mod.validate_target_triple_os("x86_64-pc-windows-msvc", "linux")


@pytest.mark.parametrize("python_platform,arch", [("win-amd64", "aarch64"), ("win32", "x86_64")])
async def test_sidecar_rejects_wrong_interpreter_arch_before_packaging(
    monkeypatch: pytest.MonkeyPatch, python_platform: str, arch: str
) -> None:
    mod = _load_script("build_sidecar")
    monkeypatch.setattr(sysconfig, "get_platform", lambda: python_platform)
    monkeypatch.setattr(sys, "platform", "win32")

    def unexpected_build(*_args: object, **_kwargs: object) -> None:
        pytest.fail("Started packaging with an incompatible interpreter")

    monkeypatch.setattr(asyncio, "create_subprocess_exec", unexpected_build)
    with pytest.raises(RuntimeError, match="architecture"):
        await mod.build_sidecar(f"{arch}-pc-windows-msvc")


@pytest.mark.parametrize("fingerprint", [True, False])
def test_dev_script_port_and_health_helpers(fingerprint: bool) -> None:
    mod = _load_script("dev")

    async def _run() -> None:
        server = await asyncio.start_server(lambda _r, w: w.close(), "127.0.0.1", 0)
        port = int(server.sockets[0].getsockname()[1])
        try:
            assert await mod._is_port_open("127.0.0.1", port) is True
            assert await mod._is_backend_healthy("127.0.0.1", port) is False
        finally:
            server.close()
            await server.wait_closed()

        async def _serve_health(_r: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
            app = "agent-harness" if fingerprint else "unrelated"
            payload = json.dumps({"app": app, "note": "agent-harness"}).encode("utf-8")
            header = (
                f"HTTP/1.1 200 OK\r\nContent-Length: {len(payload)}\r\nConnection: close\r\n\r\n"
            ).encode("ascii")
            writer.write(header)
            await writer.drain()
            if fingerprint:
                await asyncio.sleep(0.05)
            writer.write(payload)
            await writer.drain()
            writer.close()

        health_srv = await asyncio.start_server(_serve_health, "127.0.0.1", 0)
        health_port = int(health_srv.sockets[0].getsockname()[1])
        try:
            assert await mod._is_backend_healthy("127.0.0.1", health_port) is fingerprint
        finally:
            health_srv.close()
            await health_srv.wait_closed()

        exited = await asyncio.create_subprocess_exec(
            sys.executable, "-c", "import sys; sys.exit(2)"
        )
        await exited.wait()
        with pytest.raises(RuntimeError, match="exited early"):
            await mod._wait_for_ports([exited], "127.0.0.1", 19999)

    asyncio.run(_run())


def test_rust_gate_blocks_whitespace_and_brace_bypasses() -> None:
    bypasses = (
        "use std::{process};",
        "use std::{fs, net};",
        'std :: process :: Command::new("cmd")',
        '#[tauri::command(rename_all = "camelCase")]',
        "#[ command ]",
    )
    for snippet in bypasses:
        matched = bool(RUST_STD_PROCESS_DISALLOWED_RE.search(snippet)) or any(
            pat.search(snippet) for pat in RUST_FORBIDDEN_PATTERNS
        )
        assert matched, f"Bypass snippet was not caught: {snippet}"


@pytest.mark.parametrize(
    "declaration",
    [
        "[target.'cfg(windows)'.dependencies]\nextra = \"1\"",
        '[dependencies]\ntauri = { package = "unexpected", version = "1" }',
        "[target.'cfg(unix)'.build-dependencies]\n"
        'tauri-build = { package = "unexpected", version = "1" }',
        '[dev-dependencies]\nextra = "1"',
        '[workspace.dependencies]\ntauri = { package = "unexpected", version = "1" }\n'
        "[dependencies]\ntauri.workspace = true",
    ],
)
def test_rust_gate_validates_effective_cargo_packages(tmp_path: Path, declaration: str) -> None:
    shell = REPO_ROOT / "src-tauri"
    shutil.copytree(shell / "capabilities", tmp_path / "capabilities")
    shutil.copyfile(shell / "tauri.conf.json", tmp_path / "tauri.conf.json")
    (tmp_path / "Cargo.toml").write_text(declaration, encoding="utf-8")
    with pytest.raises(AssertionError, match="Cargo"):
        assert_tauri_configs_valid(tmp_path)
