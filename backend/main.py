"""FastAPI 应用装配、防盗连 CORS、错误契约序列化与 --parent-pid 看门狗入口。"""

from __future__ import annotations

import asyncio
import ctypes
import errno
import functools
import os
import socket
import sys
from collections.abc import AsyncGenerator
from contextlib import asynccontextmanager, suppress
from pathlib import Path

import uvicorn
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from api.listener import bind_listener
from api.routes_agents import hook_router as agents_hook_router
from api.routes_agents import router as agents_router
from api.routes_preview import router as preview_router
from api.routes_tasks import router as tasks_router
from api.routes_workspace import router as workspace_router
from api.routes_workspaces import public_router as workspaces_public_router
from api.routes_workspaces import router as workspaces_router
from api.security import allowed_origins_for
from api.watchdog import default_user_data_dir as _default_user_data_dir
from api.watchdog import default_user_workspace as _default_user_workspace
from api.watchdog import is_dir_writable_sync as _is_dir_writable_sync
from api.watchdog import parse_args, register_exception_handlers
from api.ws import router as ws_router
from core.local_endpoint import DEFAULT_PORT
from core.workspace_registry import WorkspaceRegistry, clear_all_session_policies

WATCHDOG_POLL_SEC = 0.25
BIND_RETRY_TIMEOUT_SEC = 3.0
BIND_RETRY_INTERVAL_SEC = 0.15
GRACEFUL_SHUTDOWN_SEC = 2
WIN_SYNCHRONIZE = 0x00100000
WIN_WAIT_TIMEOUT = 0x00000102
WIN_ERROR_ACCESS_DENIED = 5
WIN_SOCKET_ACCESS_DENIED = 10013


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


def _is_posix_zombie_sync(pid: int) -> bool:
    stat_path = Path(f"/proc/{pid}/stat")
    if not stat_path.is_file():
        return False
    try:
        raw = stat_path.read_text(encoding="utf-8", errors="replace")
        rparen = raw.rfind(")")
        return rparen != -1 and raw[rparen + 2 : rparen + 3] == "Z"
    except OSError:
        return False


def _open_win_parent_handle(parent_pid: int) -> int | None:
    if sys.platform != "win32" or parent_pid <= 0:
        return None
    kernel32 = _get_win32_kernel32()
    if kernel32 is None:
        return None
    handle = int(kernel32.OpenProcess(WIN_SYNCHRONIZE, False, parent_pid))
    return handle or None


def _is_win32_parent_alive_sync(parent_pid: int, pinned_handle: int | None) -> bool | None:
    if sys.platform != "win32":
        return None
    kernel32 = _get_win32_kernel32()
    if kernel32 is None:
        return None
    if pinned_handle is not None:
        return int(kernel32.WaitForSingleObject(pinned_handle, 0)) == WIN_WAIT_TIMEOUT
    handle = kernel32.OpenProcess(WIN_SYNCHRONIZE, False, parent_pid)
    if not handle:
        return ctypes.get_last_error() == WIN_ERROR_ACCESS_DENIED
    try:
        return int(kernel32.WaitForSingleObject(handle, 0)) == WIN_WAIT_TIMEOUT
    finally:
        kernel32.CloseHandle(handle)


def is_parent_alive_sync(parent_pid: int, pinned_handle: int | None = None) -> bool:
    if parent_pid <= 0:
        return False
    if sys.platform == "win32":
        win_alive = _is_win32_parent_alive_sync(parent_pid, pinned_handle)
        if win_alive is not None:
            return win_alive
    try:
        os.kill(parent_pid, 0)
        return not _is_posix_zombie_sync(parent_pid)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True


def create_app(
    initial_workspace: Path | None = None,
    api_port: int = DEFAULT_PORT,
    parent_pid: int | None = None,
    recent_store_path: Path | None = None,
    allow_dev_origin: bool = False,
) -> FastAPI:
    workspace = initial_workspace or Path.cwd()

    @asynccontextmanager
    async def _lifespan(app_instance: FastAPI) -> AsyncGenerator[None, None]:
        registry = WorkspaceRegistry(workspace, api_port, parent_pid, recent_store_path)
        app_instance.state.registry = registry
        preview_origins = tuple(sorted(allowed_origins_for(allow_dev_origin)))
        try:
            await registry.startup(preview_parent_origins=preview_origins)
            yield
        finally:
            await registry.shutdown()

    app = FastAPI(
        title="Agent Harness Backend",
        version="0.1.0",
        lifespan=_lifespan,
        docs_url="/docs" if allow_dev_origin else None,
        redoc_url="/redoc" if allow_dev_origin else None,
        openapi_url="/openapi.json" if allow_dev_origin else None,
    )
    app.state.allow_dev_origin = allow_dev_origin
    app.add_middleware(
        CORSMiddleware,
        allow_origins=sorted(allowed_origins_for(allow_dev_origin)),
        allow_credentials=True,
        allow_methods=["*"],
        allow_headers=["Content-Type", "X-Harness-Client", "X-Harness-Parent-Pid"],
    )
    register_exception_handlers(app)
    app.include_router(workspaces_public_router)
    app.include_router(workspaces_router)
    app.include_router(workspace_router)
    app.include_router(tasks_router)
    app.include_router(agents_router)
    app.include_router(agents_hook_router)
    app.include_router(preview_router)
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
        pinned = await asyncio.to_thread(_open_win_parent_handle, parent_pid)
        try:
            while not server.should_exit:
                alive = await asyncio.to_thread(is_parent_alive_sync, parent_pid, pinned)
                if not alive:
                    registry = getattr(getattr(config.app, "state", None), "registry", None)
                    if registry is not None:
                        with suppress(Exception):
                            await asyncio.shield(clear_all_session_policies(registry))
                    server.should_exit = True
                    return
                await asyncio.sleep(WATCHDOG_POLL_SEC)
        finally:
            if pinned is not None and (k32 := _get_win32_kernel32()) is not None:
                k32.CloseHandle(pinned)

    watchdog_task = asyncio.create_task(_watchdog())
    try:
        await server.serve(sockets=[listener])
    finally:
        watchdog_task.cancel()
        with suppress(asyncio.CancelledError):
            await watchdog_task


async def _run_backend() -> None:
    args = parse_args()
    listener = await _reserve_listener(args.host, args.port, args.parent_pid)
    if listener is None:
        return
    with listener:
        workspace = await asyncio.to_thread(resolve_initial_workspace, args.workspace)
        recent_path = (await asyncio.to_thread(_default_user_data_dir)) / "recent_workspaces.json"
        app = create_app(
            workspace,
            listener.getsockname()[1],
            args.parent_pid,
            recent_path,
            allow_dev_origin=bool(getattr(args, "allow_dev_origin", False)),
        )
        config = uvicorn.Config(
            app, host=args.host, port=args.port, timeout_graceful_shutdown=GRACEFUL_SHUTDOWN_SEC
        )
        await _serve_with_watchdog(config, args.parent_pid, listener)


if __name__ == "__main__":
    asyncio.run(_run_backend())
