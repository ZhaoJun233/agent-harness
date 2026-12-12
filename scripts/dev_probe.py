"""开发启动器端口与后端健康指纹异步探测纯函数。"""

from __future__ import annotations

import asyncio
import json
import os
import shutil
import signal
import sys
import urllib.error
import urllib.request
from collections.abc import Mapping, Sequence
from contextlib import suppress
from http import HTTPStatus
from pathlib import Path
from typing import Protocol, cast

HTTP_PROBE_TIMEOUT_SEC = 1.0
HTTP_READ_LIMIT = 4096
READY_TIMEOUT_SEC = 30.0
POLL_INTERVAL_SEC = 0.25
TERM_GRACE_SEC = 2.5
TERM_POLL_SEC = 0.05
TERMINATE_WAIT_SEC = 3.0
FRONTEND_PORT = 5173
DEFAULT_HOST = "127.0.0.1"
REPO_ROOT = Path(__file__).resolve().parent.parent
FRONTEND_DIR = REPO_ROOT / "frontend"


class _ClosableJob(Protocol):
    def terminate_and_close(self) -> None: ...


class _TerminableProc(Protocol):
    @property
    def pid(self) -> int: ...
    @property
    def returncode(self) -> int | None: ...
    def kill(self) -> None: ...
    async def wait(self) -> int: ...


def build_env() -> dict[str, str]:
    env = os.environ.copy()
    py_dir = str(Path(sys.executable).resolve().parent)
    fe_dir = str(FRONTEND_DIR / "node_modules/.bin")
    env["PATH"] = os.pathsep.join(
        [py_dir, fe_dir, str(Path.home() / ".cargo/bin"), env.get("PATH", "")]
    )
    return env


def resolve_bin(binary: str, env: Mapping[str, str]) -> str:
    resolved = shutil.which(binary, path=env.get("PATH"))
    if resolved is None:
        raise RuntimeError(f"Required executable not found in PATH: {binary}")
    return resolved


def _parse_host_triple(rustc_stdout: str) -> str:
    for line in rustc_stdout.splitlines():
        if line.startswith("host:") and (triple := line.split(":", 1)[1].strip()):
            return triple
    raise RuntimeError("Failed to parse host triple from `rustc -vV` output")


async def detect_host_triple(env: Mapping[str, str]) -> str:
    proc = await asyncio.create_subprocess_exec(
        resolve_bin("rustc", env),
        "-vV",
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
        env=dict(env),
    )
    out, err = await proc.communicate()
    if proc.returncode != 0:
        raise RuntimeError(f"`rustc -vV` failed: {err.decode('utf-8', errors='replace').strip()}")
    return _parse_host_triple(out.decode("utf-8", errors="replace"))


class _WaitableProc(Protocol):
    @property
    def returncode(self) -> int | None: ...


async def is_port_open(host: str, port: int) -> bool:
    try:
        _, writer = await asyncio.open_connection(host, port)
    except OSError:
        return False
    writer.close()
    with suppress(OSError):
        await writer.wait_closed()
    return True


def _http_get_sync(url: str) -> tuple[int, bytes]:
    req = urllib.request.Request(url, method="GET")
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    with opener.open(req, timeout=HTTP_PROBE_TIMEOUT_SEC) as resp:
        return int(resp.status), resp.read(HTTP_READ_LIMIT + 1)


async def is_backend_healthy(host: str, port: int) -> bool:
    probe_host = "127.0.0.1" if host.lower() == "localhost" else host
    try:
        status_code, body = await asyncio.to_thread(
            _http_get_sync, f"http://{probe_host}:{port}/api/health"
        )
    except (urllib.error.URLError, TimeoutError, OSError):
        return False
    if status_code != HTTPStatus.OK or len(body) > HTTP_READ_LIMIT:
        return False
    try:
        payload: object = json.loads(body)
    except (ValueError, RecursionError):
        return False
    return isinstance(payload, dict) and cast(dict[str, object], payload).get("app") in (
        "agent-harness",
        "lockbay",
    )


async def is_frontend_ready(host: str, port: int) -> bool:
    try:
        status_code, _ = await asyncio.to_thread(_http_get_sync, f"http://{host}:{port}/")
        return status_code == HTTPStatus.OK
    except (urllib.error.URLError, TimeoutError, OSError):
        return False


async def wait_for_ports(procs: Sequence[_WaitableProc], host: str, backend_port: int) -> None:
    loop = asyncio.get_running_loop()
    deadline = loop.time() + READY_TIMEOUT_SEC
    while loop.time() < deadline:
        for proc in procs:
            if proc.returncode is not None:
                raise RuntimeError(f"Service process exited early with code {proc.returncode}")
        if await is_backend_healthy(host, backend_port) and await is_frontend_ready(
            DEFAULT_HOST, FRONTEND_PORT
        ):
            return
        await asyncio.sleep(POLL_INTERVAL_SEC)
    raise RuntimeError(f"Timed out waiting for {host}:{backend_port} and :{FRONTEND_PORT}")


def touch_placeholder_sync(target: Path) -> bool:
    target.parent.mkdir(parents=True, exist_ok=True)
    if target.exists():
        return False
    target.write_bytes(b"")
    if os.name != "nt":
        target.chmod(0o755)
    return True


TAURI_EXTERNAL_BINS = ("lockbayd", "lockbay")


async def ensure_tauri_binary_placeholders(
    repo_root: Path, env: Mapping[str, str]
) -> list[Path]:
    """按宿主目标三元组补齐缺失的 Tauri externalBin 占位文件，仅返回本次新建的路径。"""
    rustc = shutil.which("rustc", path=env.get("PATH"))
    if rustc is None:
        return []
    try:
        proc = await asyncio.create_subprocess_exec(
            rustc,
            "-vV",
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            env=dict(env),
        )
    except OSError:
        return []
    stdout_bytes, _ = await proc.communicate()
    if proc.returncode != 0:
        return []
    for line in stdout_bytes.decode("utf-8", errors="replace").splitlines():
        if line.startswith("host:") and (triple := line.split(":", 1)[1].strip()):
            suffix = ".exe" if "windows" in triple.lower() else ""
            created: list[Path] = []
            for base in TAURI_EXTERNAL_BINS:
                target = repo_root / "src-tauri" / "binaries" / f"{base}-{triple}{suffix}"
                if await asyncio.to_thread(touch_placeholder_sync, target):
                    created.append(target)
            return created
    return []


async def terminate_tree(proc: _TerminableProc, job: _ClosableJob | None = None) -> None:
    if sys.platform == "win32":
        if job is not None:
            await asyncio.to_thread(job.terminate_and_close)
        if proc.returncode is None:
            try:
                devnull = asyncio.subprocess.DEVNULL
                killer = await asyncio.create_subprocess_exec(
                    "taskkill",
                    "/F",
                    "/T",
                    "/PID",
                    str(proc.pid),
                    stdout=devnull,
                    stderr=devnull,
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
