"""跨平台开发启动器：端口预检、Tauri 占位、纯 Rust lockbayd 鉴权引导与信号树清理。"""

from __future__ import annotations

import argparse
import asyncio
import functools
import importlib.util
import os
import shutil
import signal
import sys
from collections.abc import Awaitable, Callable, Mapping, Sequence
from contextlib import suppress
from pathlib import Path
from types import ModuleType
from typing import TYPE_CHECKING, cast

if TYPE_CHECKING:
    from win_job import WinJobObject


@functools.cache
def _load_sibling(name: str) -> ModuleType:
    path = Path(__file__).resolve().parent / f"{name}.py"
    spec = importlib.util.spec_from_file_location(f"_dev_{name}", path)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    return mod


async def _is_port_open(host: str, port: int) -> bool:
    fn = cast(Callable[[str, int], Awaitable[bool]], _load_sibling("dev_probe").is_port_open)
    return await fn(host, port)


async def _is_backend_healthy(host: str, port: int) -> bool:
    fn = cast(
        Callable[[str, int], Awaitable[bool]],
        _load_sibling("dev_probe").is_backend_healthy,
    )
    return await fn(host, port)


async def _wait_for_ports(
    procs: Sequence[asyncio.subprocess.Process], host: str, backend_port: int
) -> None:
    fn = cast(
        Callable[[Sequence[asyncio.subprocess.Process], str, int], Awaitable[None]],
        _load_sibling("dev_probe").wait_for_ports,
    )
    await fn(procs, host, backend_port)


def _attach_win_job(pid: int) -> WinJobObject | None:
    fn = cast(Callable[[int], "WinJobObject | None"], _load_sibling("win_job").attach_win_job)
    return fn(pid)


def _create_win_job() -> WinJobObject:
    fn = cast(Callable[[], "WinJobObject"], _load_sibling("win_job").create_win_job)
    return fn()


__all__ = (
    "parse_host_triple",
    "ensure_binary_placeholders",
    "_attach_win_job",
    "_is_backend_healthy",
)


REPO_ROOT = Path(__file__).resolve().parent.parent
FRONTEND_DIR = REPO_ROOT / "frontend"
BINARIES_DIR = REPO_ROOT / "src-tauri" / "binaries"
EXTERNAL_BIN_NAMES = ("lockbayd", "lockbay")
DEFAULT_HOST = "127.0.0.1"
DEFAULT_BACKEND_PORT = 18420
FRONTEND_PORT = 5173
MIN_PORT = 1
MAX_PORT = 65535
WIN_CREATE_NO_WINDOW = 0x08000000
WIN_CREATE_SUSPENDED = 0x00000004


def parse_host_triple(rustc_stdout: str) -> str:
    fn = cast(Callable[[str], str], _load_sibling("dev_probe")._parse_host_triple)
    return fn(rustc_stdout)


def ensure_binary_placeholders(binaries_dir: Path, triple: str) -> list[Path]:
    binaries_dir.mkdir(parents=True, exist_ok=True)
    suffix = ".exe" if "windows" in triple.lower() else ""
    targets: list[Path] = []
    for basename in EXTERNAL_BIN_NAMES:
        target = binaries_dir / f"{basename}-{triple}{suffix}"
        if not target.exists():
            target.write_bytes(b"")
            if os.name != "nt":
                target.chmod(0o755)
        targets.append(target)
    return targets


def _build_env() -> dict[str, str]:
    fn = cast(Callable[[], dict[str, str]], _load_sibling("dev_probe").build_env)
    return fn()


def _resolve_bin(binary: str, env: Mapping[str, str]) -> str:
    fn = cast(Callable[[str, Mapping[str, str]], str], _load_sibling("dev_probe").resolve_bin)
    return fn(binary, env)


async def _detect_host_triple(env: Mapping[str, str]) -> str:
    fn = cast(
        Callable[[Mapping[str, str]], Awaitable[str]],
        _load_sibling("dev_probe").detect_host_triple,
    )
    return await fn(env)


async def _spawn(
    cmd: Sequence[str], cwd: Path, env: Mapping[str, str]
) -> tuple[asyncio.subprocess.Process, WinJobObject | None]:
    if os.name == "nt":
        job = await asyncio.to_thread(_create_win_job)
        proc: asyncio.subprocess.Process | None = None
        try:
            proc = await asyncio.create_subprocess_exec(
                *cmd,
                cwd=str(cwd),
                env=dict(env),
                creationflags=WIN_CREATE_NO_WINDOW | WIN_CREATE_SUSPENDED,
            )
            await asyncio.to_thread(job.assign_and_resume, proc.pid)
        except BaseException:
            if proc is not None and proc.returncode is None:
                with suppress(ProcessLookupError):
                    proc.kill()
                with suppress(BaseException):
                    await asyncio.shield(proc.wait())
            await asyncio.shield(asyncio.to_thread(job.terminate_and_close))
            raise
        return proc, job
    proc = await asyncio.create_subprocess_exec(
        *cmd, cwd=str(cwd), env=dict(env), start_new_session=True
    )
    return proc, None


async def _terminate_tree(
    proc: asyncio.subprocess.Process, job: WinJobObject | None = None
) -> None:
    fn = cast(
        "Callable[[asyncio.subprocess.Process, WinJobObject | None], Awaitable[None]]",
        _load_sibling("dev_probe").terminate_tree,
    )
    await fn(proc, job)


async def _prepare_dev_env(args: argparse.Namespace) -> dict[str, str]:
    if not MIN_PORT <= args.port <= MAX_PORT:
        raise RuntimeError(f"Port must be between {MIN_PORT} and {MAX_PORT}: {args.port}")
    if not args.web_only and args.port != DEFAULT_BACKEND_PORT:
        raise RuntimeError("Custom --port is only supported with --web-only (Tauri CSP pins 18420)")
    env = _build_env()
    for port_num, name in ((args.port, "Backend"), (FRONTEND_PORT, "Frontend")):
        host_chk = args.host if name == "Backend" else DEFAULT_HOST
        if await _is_port_open(host_chk, port_num):
            raise RuntimeError(f"{name} port {host_chk}:{port_num} is already in use")
    if not args.web_only:
        await asyncio.to_thread(
            ensure_binary_placeholders, BINARIES_DIR, await _detect_host_triple(env)
        )
    return env


async def _run_dev(args: argparse.Namespace) -> int:
    env = await _prepare_dev_env(args)
    rust_mod = _load_sibling("dev_rust")
    build_cmd = cast(
        Callable[[argparse.Namespace, dict[str, str], Path, str], Awaitable[list[str]]],
        rust_mod.build_backend_cmd,
    )
    cargo_bin = _resolve_bin("cargo", env)
    be_cmd = await build_cmd(args, env, REPO_ROOT, cargo_bin)
    api_url = f"http://{args.host}:{args.port}"
    fe_env = {**env, "VITE_LOCKBAY_API_URL": api_url, "VITE_HARNESS_API_URL": api_url}
    managed: list[tuple[asyncio.subprocess.Process, WinJobObject | None]] = []
    loop, task = asyncio.get_running_loop(), asyncio.current_task()
    if os.name != "nt" and task is not None:
        with suppress(NotImplementedError):
            loop.add_signal_handler(signal.SIGTERM, task.cancel)
    try:
        prev_token = (
            None
            if args.compat_no_auth
            else await asyncio.to_thread(rust_mod.read_current_token, env)
        )
        be_proc, be_job = await _spawn(be_cmd, REPO_ROOT, env)
        managed.append((be_proc, be_job))
        if not args.compat_no_auth:
            check_healthy = functools.partial(_is_backend_healthy, args.host, args.port)
            await rust_mod.inject_dev_token(be_proc, env, fe_env, check_healthy, prev_token)
        managed.append(await _spawn([_resolve_bin("pnpm", env), "dev"], FRONTEND_DIR, fe_env))
        await _wait_for_ports([p for p, _ in managed], args.host, args.port)
        mode = "compat-no-auth" if args.compat_no_auth else "bearer-auth (Vite memory token)"
        print(f"[OK] Lockbay {api_url} & Frontend :{FRONTEND_PORT} ready [{mode}].", flush=True)
        if not args.web_only:
            tauri_bin = shutil.which("tauri", path=env.get("PATH"))
            t_cmd = [tauri_bin] if tauri_bin else [cargo_bin, "tauri"]
            managed.append(await _spawn([*t_cmd, "dev"], REPO_ROOT, env))
        done, pending = await asyncio.wait(
            [asyncio.create_task(p.wait()) for p, _ in managed], return_when=asyncio.FIRST_COMPLETED
        )
        for pending_task in pending:
            pending_task.cancel()
            with suppress(asyncio.CancelledError):
                await pending_task
        return int(next(iter(done)).result())
    finally:
        for proc, job in reversed(managed):
            with suppress(Exception):
                await _terminate_tree(proc, job)


def main() -> int:
    parser = argparse.ArgumentParser(description="Start Lockbay dev environment (pure Rust)")
    parser.add_argument("--web-only", action="store_true", help="Run without Tauri desktop shell")
    parser.add_argument("--compat-no-auth", action="store_true", help="Disable auth in lockbayd")
    parser.add_argument("--workspace", default=None, help="Initial workspace path")
    parser.add_argument("--host", choices=(DEFAULT_HOST, "localhost"), default=DEFAULT_HOST)
    parser.add_argument("--port", type=int, default=DEFAULT_BACKEND_PORT)
    with suppress(KeyboardInterrupt, asyncio.CancelledError):
        return asyncio.run(_run_dev(parser.parse_args()))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
