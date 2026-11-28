"""FastAPI 应用装配、防盗连 CORS、错误契约序列化与 --parent-pid 看门狗入口。"""

from __future__ import annotations

import asyncio
import ctypes
import errno
import functools
import os
import socket
import sys
import tempfile
from collections.abc import AsyncGenerator
from contextlib import asynccontextmanager, suppress
from pathlib import Path

import uvicorn
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from api.listener import bind_listener
from api.routes_agents import hook_router as agents_hook_router
from api.routes_agents import router as agents_router
from api.routes_tasks import router as tasks_router
from api.routes_workspace import public_router as workspace_public_router
from api.routes_workspace import router as workspace_router
from api.security import ALLOWED_ORIGINS
from api.watchdog import parse_args as _parse_args
from api.watchdog import register_exception_handlers
from api.ws import router as ws_router
from core.local_endpoint import DEFAULT_PORT
from core.runtime import WorkspaceRuntime

WATCHDOG_POLL_SEC = 0.25
BIND_RETRY_TIMEOUT_SEC = 3.0
BIND_RETRY_INTERVAL_SEC = 0.15
GRACEFUL_SHUTDOWN_SEC = 2
WIN_SYNCHRONIZE = 0x00100000
WIN_WAIT_TIMEOUT = 0x00000102
WIN_ERROR_ACCESS_DENIED = 5
WIN_SOCKET_ACCESS_DENIED = 10013


def _is_dir_writable_sync(path: Path) -> bool:
    target = path / ".harness" if (path / ".harness").is_dir() else path
    try:
        with tempfile.NamedTemporaryFile(dir=target, prefix=".harness_write_probe_"):
            return True
    except OSError:
        return False


def _default_user_data_dir() -> Path:
    if sys.platform == "win32":
        local_app = os.environ.get("LOCALAPPDATA", "").strip()
        base = Path(local_app) / "AgentHarness" if local_app else Path.home() / ".agent-harness"
    else:
        base = Path.home() / ".agent-harness"
    base.mkdir(parents=True, exist_ok=True)
    return base


def _default_user_workspace() -> Path:
    workspace = _default_user_data_dir() / "workspace"
    workspace.mkdir(parents=True, exist_ok=True)
    return workspace


def resolve_initial_workspace(explicit: str | None, cwd: Path | None = None) -> Path:
    if explicit:
        return Path(explicit)
    candidate = cwd or Path.cwd()
    if _is_dir_writable_sync(candidate):
        return candidate
    return _default_user_workspace()


@functools.cache
def _get_win32_kernel32() -> ctypes.CDLL | None:
    if sys.platform != "win32":
        return None
    from ctypes import wintypes

    dll = ctypes.WinDLL("kernel32", use_last_error=True)
    dll.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    dll.OpenProcess.restype = wintypes.HANDLE
    dll.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
    dll.WaitForSingleObject.restype = wintypes.DWORD
    dll.CloseHandle.argtypes = [wintypes.HANDLE]
    dll.CloseHandle.restype = wintypes.BOOL
    return dll


def is_parent_alive_sync(parent_pid: int) -> bool:
    if parent_pid <= 0:
        return False
    if sys.platform == "win32":
        kernel32 = _get_win32_kernel32()
        if kernel32 is not None:
            handle = kernel32.OpenProcess(WIN_SYNCHRONIZE, False, parent_pid)
            if not handle:
                return ctypes.get_last_error() == WIN_ERROR_ACCESS_DENIED
            try:
                wait_res = kernel32.WaitForSingleObject(handle, 0)
                return int(wait_res) == WIN_WAIT_TIMEOUT
            finally:
                kernel32.CloseHandle(handle)
    try:
        os.kill(parent_pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True


def create_app(
    initial_workspace: Path | None = None,
    api_port: int = DEFAULT_PORT,
    parent_pid: int | None = None,
    recent_store_path: Path | None = None,
) -> FastAPI:
    workspace = initial_workspace or Path.cwd()

    @asynccontextmanager
    async def _lifespan(app_instance: FastAPI) -> AsyncGenerator[None, None]:
        runtime = WorkspaceRuntime(workspace, api_port, parent_pid, recent_store_path)
        app_instance.state.runtime = runtime
        await runtime.startup()
        try:
            yield
        finally:
            await runtime.shutdown()

    app = FastAPI(title="Agent Harness Backend", version="0.1.0", lifespan=_lifespan)
    app.add_middleware(
        CORSMiddleware,
        allow_origins=sorted(ALLOWED_ORIGINS),
        allow_credentials=True,
        allow_methods=["*"],
        allow_headers=["Content-Type", "X-Harness-Client", "X-Harness-Parent-Pid"],
    )
    register_exception_handlers(app)
    app.include_router(workspace_public_router)
    app.include_router(workspace_router)
    app.include_router(tasks_router)
    app.include_router(agents_router)
    app.include_router(agents_hook_router)
    app.include_router(ws_router)
    return app


async def _reserve_listener(host: str, port: int, parent_pid: int | None) -> socket.socket | None:
    loop = asyncio.get_running_loop()
    deadline = loop.time() + BIND_RETRY_TIMEOUT_SEC
    while True:
        if parent_pid is not None and not await asyncio.to_thread(is_parent_alive_sync, parent_pid):
            return None
        try:
            return bind_listener(host, port)
        except OSError as exc:
            busy = exc.errno == errno.EADDRINUSE or (
                getattr(exc, "winerror", None) == WIN_SOCKET_ACCESS_DENIED
            )
            if parent_pid is None or not busy or loop.time() >= deadline:
                raise SystemExit(f"Cannot listen on {host}:{port}: {exc}") from exc
        await asyncio.sleep(BIND_RETRY_INTERVAL_SEC)


async def _serve_with_watchdog(
    config: uvicorn.Config, parent_pid: int | None, listener: socket.socket
) -> None:
    server = uvicorn.Server(config)

    async def _watchdog() -> None:
        if parent_pid is None:
            return
        while not server.should_exit:
            if not await asyncio.to_thread(is_parent_alive_sync, parent_pid):
                runtime = getattr(getattr(config.app, "state", None), "runtime", None)
                if runtime is not None:
                    with suppress(Exception):
                        await asyncio.shield(runtime.policy.clear_scope())
                server.should_exit = True
                return
            await asyncio.sleep(WATCHDOG_POLL_SEC)

    watchdog_task = asyncio.create_task(_watchdog())
    try:
        await server.serve(sockets=[listener])
    finally:
        watchdog_task.cancel()
        with suppress(asyncio.CancelledError):
            await watchdog_task


async def _run_backend() -> None:
    args = _parse_args()
    listener = await _reserve_listener(args.host, args.port, args.parent_pid)
    if listener is None:
        return
    with listener:
        workspace = await asyncio.to_thread(resolve_initial_workspace, args.workspace)
        recent_path = await asyncio.to_thread(
            lambda: _default_user_data_dir() / "recent_workspaces.json"
        )
        app = create_app(workspace, listener.getsockname()[1], args.parent_pid, recent_path)
        config = uvicorn.Config(
            app, host=args.host, port=args.port, timeout_graceful_shutdown=GRACEFUL_SHUTDOWN_SEC
        )
        await _serve_with_watchdog(config, args.parent_pid, listener)


if __name__ == "__main__":
    asyncio.run(_run_backend())
