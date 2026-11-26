"""跨平台开发启动器：注入 Cargo 路径、生成 Sidecar 占位并并行拉起前后端与 Tauri 窗口。"""

from __future__ import annotations

import argparse
import asyncio
import os
import shutil
import signal
import sys
from collections.abc import Mapping, Sequence
from contextlib import suppress
from pathlib import Path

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
TERM_GRACE_SEC = 0.25
WIN_CREATE_NEW_PROCESS_GROUP = 0x00000200


def parse_host_triple(rustc_stdout: str) -> str:
    for line in rustc_stdout.splitlines():
        if line.startswith("host:"):
            triple = line.split(":", 1)[1].strip()
            if triple:
                return triple
    raise RuntimeError("Failed to parse host triple from `rustc -vV` output")


def sidecar_filename(triple: str) -> str:
    suffix = ".exe" if "windows" in triple.lower() else ""
    return f"{SIDECAR_BASENAME}-{triple}{suffix}"


def ensure_sidecar_placeholder(binaries_dir: Path, triple: str) -> Path:
    binaries_dir.mkdir(parents=True, exist_ok=True)
    target = binaries_dir / sidecar_filename(triple)
    if not target.exists():
        target.write_bytes(b"")
        if os.name != "nt":
            target.chmod(0o755)
    return target


def _build_env() -> dict[str, str]:
    env = os.environ.copy()
    extra_bins = [
        str(Path(sys.executable).resolve().parent),
        str(FRONTEND_DIR / "node_modules" / ".bin"),
        str(Path.home() / ".cargo" / "bin"),
    ]
    env["PATH"] = os.pathsep.join([*extra_bins, env.get("PATH", "")])
    return env


def _resolve_bin(binary: str, env: Mapping[str, str]) -> str:
    resolved = shutil.which(binary, path=env.get("PATH"))
    if resolved is None:
        raise RuntimeError(f"Required executable not found in PATH: {binary}")
    return resolved


async def _detect_host_triple(env: Mapping[str, str]) -> str:
    rustc = _resolve_bin("rustc", env)
    proc = await asyncio.create_subprocess_exec(
        rustc,
        "-vV",
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
        env=dict(env),
    )
    stdout_bytes, stderr_bytes = await proc.communicate()
    if proc.returncode != 0:
        err = stderr_bytes.decode("utf-8", errors="replace").strip()
        raise RuntimeError(f"`rustc -vV` failed: {err}")
    return parse_host_triple(stdout_bytes.decode("utf-8", errors="replace"))


async def _spawn_process(
    cmd: Sequence[str], cwd: Path, env: Mapping[str, str]
) -> asyncio.subprocess.Process:
    if os.name == "nt":
        return await asyncio.create_subprocess_exec(
            *cmd,
            cwd=str(cwd),
            env=dict(env),
            creationflags=WIN_CREATE_NEW_PROCESS_GROUP,
        )
    return await asyncio.create_subprocess_exec(
        *cmd,
        cwd=str(cwd),
        env=dict(env),
        start_new_session=True,
    )


async def _terminate_tree(proc: asyncio.subprocess.Process) -> None:
    if proc.returncode is not None:
        return
    if os.name == "nt":
        killer = await asyncio.create_subprocess_exec(
            "taskkill",
            "/F",
            "/T",
            "/PID",
            str(proc.pid),
            stdout=asyncio.subprocess.DEVNULL,
            stderr=asyncio.subprocess.DEVNULL,
        )
        await asyncio.shield(killer.wait())
        with suppress(ProcessLookupError):
            await proc.wait()
        return
    getpgid = getattr(os, "getpgid", None)
    killpg = getattr(os, "killpg", None)
    if callable(getpgid) and callable(killpg):
        with suppress(OSError):
            pgid = getpgid(proc.pid)
            killpg(pgid, signal.SIGTERM)
            await asyncio.sleep(TERM_GRACE_SEC)
            sigkill = getattr(signal, "SIGKILL", signal.SIGTERM)
            killpg(pgid, sigkill)
    with suppress(ProcessLookupError):
        await proc.wait()


async def _is_port_open(host: str, port: int) -> bool:
    try:
        _, writer = await asyncio.open_connection(host, port)
    except OSError:
        return False
    writer.close()
    with suppress(OSError):
        await writer.wait_closed()
    return True


async def _wait_for_ports(
    procs: Sequence[asyncio.subprocess.Process],
    targets: Sequence[tuple[str, int]],
) -> None:
    loop = asyncio.get_running_loop()
    deadline = loop.time() + READY_TIMEOUT_SEC
    while loop.time() < deadline:
        for proc in procs:
            if proc.returncode is not None:
                raise RuntimeError(f"Service process exited early with code {proc.returncode}")
        ready = [await _is_port_open(host, port) for host, port in targets]
        if all(ready):
            return
        await asyncio.sleep(POLL_INTERVAL_SEC)
    raise RuntimeError(f"Timed out waiting for services: {list(targets)}")


def _resolve_tauri_cmd(env: Mapping[str, str]) -> list[str]:
    tauri_bin = shutil.which("tauri", path=env.get("PATH"))
    if tauri_bin is not None:
        return [tauri_bin, "dev"]
    cargo_bin = _resolve_bin("cargo", env)
    return [cargo_bin, "tauri", "dev"]


async def _run_dev(args: argparse.Namespace) -> int:
    env = _build_env()
    if not args.web_only:
        triple = await _detect_host_triple(env)
        await asyncio.to_thread(ensure_sidecar_placeholder, BINARIES_DIR, triple)

    backend_cmd = [
        sys.executable,
        str(BACKEND_DIR / "main.py"),
        "--host",
        args.host,
        "--port",
        str(args.port),
        "--parent-pid",
        str(os.getpid()),
    ]
    if args.workspace:
        backend_cmd.extend(["--workspace", args.workspace])
    frontend_cmd = [_resolve_bin("pnpm", env), "dev"]

    procs: list[asyncio.subprocess.Process] = []
    try:
        backend_proc = await _spawn_process(backend_cmd, REPO_ROOT, env)
        procs.append(backend_proc)
        frontend_proc = await _spawn_process(frontend_cmd, FRONTEND_DIR, env)
        procs.append(frontend_proc)
        await _wait_for_ports(procs, [(args.host, args.port), (DEFAULT_HOST, FRONTEND_PORT)])
        print(
            f"[OK] Backend http://{args.host}:{args.port} "
            f"& Frontend http://{DEFAULT_HOST}:{FRONTEND_PORT} ready.",
            flush=True,
        )
        if not args.web_only:
            tauri_proc = await _spawn_process(_resolve_tauri_cmd(env), REPO_ROOT, env)
            procs.append(tauri_proc)
        wait_tasks = [asyncio.create_task(proc.wait()) for proc in procs]
        done, pending = await asyncio.wait(wait_tasks, return_when=asyncio.FIRST_COMPLETED)
        for task in pending:
            task.cancel()
            with suppress(asyncio.CancelledError):
                await task
        first_code = next(iter(done)).result()
        return int(first_code)
    finally:
        for proc in reversed(procs):
            await _terminate_tree(proc)


def main() -> int:
    parser = argparse.ArgumentParser(description="Start Agent Harness dev environment")
    parser.add_argument(
        "--web-only", action="store_true", help="Run backend + frontend without Tauri"
    )
    parser.add_argument("--workspace", default=None, help="Initial workspace path")
    parser.add_argument("--host", default=DEFAULT_HOST)
    parser.add_argument("--port", type=int, default=DEFAULT_BACKEND_PORT)
    args = parser.parse_args()
    with suppress(KeyboardInterrupt):
        return asyncio.run(_run_dev(args))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
