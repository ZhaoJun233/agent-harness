"""跨平台开发启动器：端口预检、Sidecar 占位、并行拉起服务与信号树清理。"""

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
    fn = cast(Callable[[str, int], Awaitable[bool]], _load_sibling("dev_probe").is_backend_healthy)
    return await fn(host, port)


def _attach_win_job(pid: int) -> WinJobObject | None:
    fn = cast(Callable[[int], "WinJobObject | None"], _load_sibling("win_job").attach_win_job)
    return fn(pid)


REPO_ROOT = Path(__file__).resolve().parent.parent
BACKEND_DIR = REPO_ROOT / "backend"
FRONTEND_DIR = REPO_ROOT / "frontend"
BINARIES_DIR = REPO_ROOT / "src-tauri" / "binaries"
SIDECAR_BASENAME = "agent-harness-backend"
DEFAULT_HOST = "127.0.0.1"
DEFAULT_BACKEND_PORT = 18420
FRONTEND_PORT = 5173
READY_TIMEOUT_SEC = 30.0
POLL_INTERVAL_SEC = 0.25
TERM_GRACE_SEC = 2.5
TERM_POLL_SEC = 0.05
TERMINATE_WAIT_SEC = 3.0
MIN_PORT = 1
MAX_PORT = 65535
WIN_CREATE_NO_WINDOW = 0x08000000
WIN_CREATE_NEW_PROCESS_GROUP = 0x00000200


def parse_host_triple(rustc_stdout: str) -> str:
    for line in rustc_stdout.splitlines():
        if line.startswith("host:") and (triple := line.split(":", 1)[1].strip()):
            return triple
    raise RuntimeError("Failed to parse host triple from `rustc -vV` output")


def ensure_sidecar_placeholder(binaries_dir: Path, triple: str) -> Path:
    binaries_dir.mkdir(parents=True, exist_ok=True)
    suffix = ".exe" if "windows" in triple.lower() else ""
    target = binaries_dir / f"{SIDECAR_BASENAME}-{triple}{suffix}"
    if not target.exists():
        target.write_bytes(b"")
        if os.name != "nt":
            target.chmod(0o755)
    return target


def _build_env() -> dict[str, str]:
    env = os.environ.copy()
    py_dir = str(Path(sys.executable).resolve().parent)
    fe_dir = str(FRONTEND_DIR / "node_modules/.bin")
    env["PATH"] = os.pathsep.join(
        [py_dir, fe_dir, str(Path.home() / ".cargo/bin"), env.get("PATH", "")]
    )
    return env


def _resolve_bin(binary: str, env: Mapping[str, str]) -> str:
    resolved = shutil.which(binary, path=env.get("PATH"))
    if resolved is None:
        raise RuntimeError(f"Required executable not found in PATH: {binary}")
    return resolved


async def _detect_host_triple(env: Mapping[str, str]) -> str:
    proc = await asyncio.create_subprocess_exec(
        _resolve_bin("rustc", env),
        "-vV",
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
        env=dict(env),
    )
    out, err = await proc.communicate()
    if proc.returncode != 0:
        raise RuntimeError(f"`rustc -vV` failed: {err.decode('utf-8', errors='replace').strip()}")
    return parse_host_triple(out.decode("utf-8", errors="replace"))


async def _spawn(
    cmd: Sequence[str], cwd: Path, env: Mapping[str, str]
) -> tuple[asyncio.subprocess.Process, WinJobObject | None]:
    if os.name == "nt":
        proc = await asyncio.create_subprocess_exec(
            *cmd, cwd=str(cwd), env=dict(env), creationflags=WIN_CREATE_NO_WINDOW
        )
        return proc, await asyncio.to_thread(_attach_win_job, proc.pid)
    proc = await asyncio.create_subprocess_exec(
        *cmd, cwd=str(cwd), env=dict(env), start_new_session=True
    )
    return proc, None


async def _terminate_tree(
    proc: asyncio.subprocess.Process, job: WinJobObject | None = None
) -> None:
    if sys.platform == "win32":
        if job is not None:
            await asyncio.to_thread(job.terminate_and_close)
        if proc.returncode is None:
            try:
                devnull = asyncio.subprocess.DEVNULL
                killer = await asyncio.create_subprocess_exec(
                    "taskkill", "/F", "/T", "/PID", str(proc.pid), stdout=devnull, stderr=devnull
                )
                await asyncio.shield(killer.wait())
            except OSError:
                with suppress(ProcessLookupError):
                    proc.kill()
        with suppress(ProcessLookupError, TimeoutError):
            await asyncio.wait_for(proc.wait(), timeout=TERMINATE_WAIT_SEC)
        return
    with suppress(ProcessLookupError, PermissionError):
        os.killpg(proc.pid, signal.SIGTERM)
        deadline = asyncio.get_running_loop().time() + TERM_GRACE_SEC
        while asyncio.get_running_loop().time() < deadline:
            os.killpg(proc.pid, 0)
            await asyncio.sleep(TERM_POLL_SEC)
        os.killpg(proc.pid, signal.SIGKILL)
    with suppress(ProcessLookupError, TimeoutError):
        await asyncio.wait_for(proc.wait(), timeout=TERMINATE_WAIT_SEC)


async def _wait_for_ports(
    procs: Sequence[asyncio.subprocess.Process], host: str, backend_port: int
) -> None:
    loop = asyncio.get_running_loop()
    deadline = loop.time() + READY_TIMEOUT_SEC
    while loop.time() < deadline:
        for proc in procs:
            if proc.returncode is not None:
                raise RuntimeError(f"Service process exited early with code {proc.returncode}")
        be_ok = await _is_backend_healthy(host, backend_port)
        if be_ok and await _is_port_open(DEFAULT_HOST, FRONTEND_PORT):
            return
        await asyncio.sleep(POLL_INTERVAL_SEC)
    raise RuntimeError(f"Timed out waiting for {host}:{backend_port} and :{FRONTEND_PORT}")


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
        triple = await _detect_host_triple(env)
        await asyncio.to_thread(ensure_sidecar_placeholder, BINARIES_DIR, triple)
    return env


async def _run_dev(args: argparse.Namespace) -> int:
    env = await _prepare_dev_env(args)
    be_cmd = [sys.executable, str(BACKEND_DIR / "main.py"), "--host", args.host]
    be_cmd += ["--port", str(args.port), "--parent-pid", str(os.getpid())]
    if args.workspace:
        be_cmd.extend(["--workspace", args.workspace])
    fe_env = {**env, "VITE_HARNESS_API_URL": f"http://{args.host}:{args.port}"}
    managed: list[tuple[asyncio.subprocess.Process, WinJobObject | None]] = []
    loop, task = asyncio.get_running_loop(), asyncio.current_task()
    if os.name != "nt" and task is not None:
        with suppress(NotImplementedError):
            loop.add_signal_handler(signal.SIGTERM, task.cancel)
    try:
        managed.append(await _spawn(be_cmd, REPO_ROOT, env))
        managed.append(await _spawn([_resolve_bin("pnpm", env), "dev"], FRONTEND_DIR, fe_env))
        await _wait_for_ports([p for p, _ in managed], args.host, args.port)
        print(f"[OK] Backend http://{args.host}:{args.port} & Frontend ready.", flush=True)
        if not args.web_only:
            tauri_bin = shutil.which("tauri", path=env.get("PATH"))
            tauri_cmd = (
                [tauri_bin, "dev"] if tauri_bin else [_resolve_bin("cargo", env), "tauri", "dev"]
            )
            managed.append(await _spawn(tauri_cmd, REPO_ROOT, env))
        done, pending = await asyncio.wait(
            [asyncio.create_task(p.wait()) for p, _ in managed],
            return_when=asyncio.FIRST_COMPLETED,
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
    parser = argparse.ArgumentParser(description="Start Agent Harness dev environment")
    parser.add_argument("--web-only", action="store_true", help="Run without Tauri")
    parser.add_argument("--workspace", default=None, help="Initial workspace path")
    parser.add_argument("--host", choices=(DEFAULT_HOST, "localhost"), default=DEFAULT_HOST)
    parser.add_argument("--port", type=int, default=DEFAULT_BACKEND_PORT)
    with suppress(KeyboardInterrupt, asyncio.CancelledError):
        return asyncio.run(_run_dev(parser.parse_args()))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
