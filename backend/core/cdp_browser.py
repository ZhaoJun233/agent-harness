"""本机 Edge/Chrome/Chromium 探测、无头进程树启停与 DevTools 端口读取。"""

from __future__ import annotations

import asyncio
import os
import shutil
import signal
import sys
import tempfile
from collections.abc import Sequence
from contextlib import suppress
from pathlib import Path

from pydantic import BaseModel, ConfigDict

from models.preview import CdpStatusResponse

WIN_NEW_PROCESS_GROUP = 0x00000200
WIN_CREATE_NO_WINDOW = 0x08000000
DEVTOOLS_POLL_INTERVAL_SEC = 0.05
DEVTOOLS_WAIT_SEC = 8.0
SIGTERM_GRACE_SEC = 0.3
PROC_WAIT_TIMEOUT_SEC = 3.0
KILLER_REAP_TIMEOUT_SEC = 1.0
RMDIR_RETRIES = 10
RMDIR_RETRY_DELAY_SEC = 0.15
MIN_PORT = 1
MAX_PORT = 65535
MIN_DEVTOOLS_LINES = 2

WIN_BROWSER_CANDIDATES: tuple[tuple[str, tuple[str, ...], str], ...] = (
    ("Microsoft Edge", ("msedge", "msedge.exe"), r"Microsoft\Edge\Application\msedge.exe"),
    ("Google Chrome", ("chrome", "chrome.exe"), r"Google\Chrome\Application\chrome.exe"),
    ("Chromium", ("chromium", "chromium.exe"), r"Chromium\Application\chrome.exe"),
)
WIN_ROOT_ENV_VARS: tuple[str, ...] = ("ProgramFiles", "ProgramFiles(x86)", "LocalAppData")
MAC_BROWSER_CANDIDATES: tuple[tuple[str, tuple[str, ...]], ...] = (
    ("Microsoft Edge", ("microsoft-edge",)),
    ("Google Chrome", ("google-chrome",)),
    ("Chromium", ("chromium",)),
)
LINUX_BROWSER_CANDIDATES: tuple[tuple[str, str], ...] = (
    ("Microsoft Edge", "microsoft-edge"),
    ("Microsoft Edge", "microsoft-edge-stable"),
    ("Google Chrome", "google-chrome"),
    ("Google Chrome", "google-chrome-stable"),
    ("Chromium", "chromium"),
    ("Chromium", "chromium-browser"),
)
HEADLESS_BASE_ARGS: tuple[str, ...] = (
    "--headless=new",
    "--disable-gpu",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-extensions",
    "--disable-background-networking",
    "--disable-sync",
    "--metrics-recording-only",
    "--remote-debugging-address=127.0.0.1",
    "--remote-debugging-port=0",
    "--proxy-server=direct://",
)


class BrowserBinary(BaseModel):
    model_config = ConfigDict(frozen=True)

    name: str
    path: str


def _first_which(commands: Sequence[str]) -> str | None:
    for cmd in commands:
        found = shutil.which(cmd)
        if found and Path(found).is_file():
            return str(Path(found).resolve())
    return None


def _detect_windows_browser_sync() -> BrowserBinary | None:
    roots = [Path(val) for key in WIN_ROOT_ENV_VARS if (val := os.environ.get(key))]
    for name, cmds, rel_exe in WIN_BROWSER_CANDIDATES:
        if found := _first_which(cmds):
            return BrowserBinary(name=name, path=found)
        for root in roots:
            candidate = root / rel_exe
            if candidate.is_file():
                return BrowserBinary(name=name, path=str(candidate.resolve()))
    return None


def _detect_macos_browser_sync() -> BrowserBinary | None:
    for name, cmds in MAC_BROWSER_CANDIDATES:
        candidate = Path(f"/Applications/{name}.app/Contents/MacOS/{name}")
        if candidate.is_file():
            return BrowserBinary(name=name, path=str(candidate))
        if found := _first_which(cmds):
            return BrowserBinary(name=name, path=found)
    return None


def _detect_linux_browser_sync() -> BrowserBinary | None:
    for name, cmd in LINUX_BROWSER_CANDIDATES:
        if found := _first_which((cmd,)):
            return BrowserBinary(name=name, path=found)
    return None


def detect_local_browser_sync() -> BrowserBinary | None:
    if sys.platform == "win32":
        return _detect_windows_browser_sync()
    if sys.platform == "darwin":
        return _detect_macos_browser_sync()
    return _detect_linux_browser_sync()


async def probe_cdp_status() -> CdpStatusResponse:
    binary = await asyncio.to_thread(detect_local_browser_sync)
    if binary is None:
        return CdpStatusResponse(available=False)
    return CdpStatusResponse(available=True, browser_name=binary.name, executable_path=binary.path)


def _mkdtemp_sync() -> Path:
    return Path(tempfile.mkdtemp(prefix="harness-cdp-"))


async def create_temp_user_data_dir() -> Path:
    return await asyncio.to_thread(_mkdtemp_sync)


def _rmtree_sync(path: Path) -> bool:
    if not path.exists():
        return True
    try:
        shutil.rmtree(path)
        return True
    except OSError:
        return False


async def cleanup_temp_dir(path: Path | None) -> None:
    if path is None:
        return
    for _ in range(RMDIR_RETRIES):
        if await asyncio.to_thread(_rmtree_sync, path):
            return
        await asyncio.sleep(RMDIR_RETRY_DELAY_SEC)
    await asyncio.to_thread(shutil.rmtree, path, True)


async def launch_headless_browser(
    binary: BrowserBinary, user_data_dir: Path
) -> asyncio.subprocess.Process:
    args = (*HEADLESS_BASE_ARGS, f"--user-data-dir={user_data_dir}", "about:blank")
    devnull = asyncio.subprocess.DEVNULL
    if os.name == "nt":
        return await asyncio.create_subprocess_exec(
            binary.path,
            *args,
            stdin=devnull,
            stdout=devnull,
            stderr=devnull,
            creationflags=WIN_NEW_PROCESS_GROUP | WIN_CREATE_NO_WINDOW,
        )
    return await asyncio.create_subprocess_exec(
        binary.path, *args, stdin=devnull, stdout=devnull, stderr=devnull, start_new_session=True
    )


def _read_active_port_sync(user_data_dir: Path) -> int | None:
    port_file = user_data_dir / "DevToolsActivePort"
    if not port_file.is_file():
        return None
    try:
        lines = [line.strip() for line in port_file.read_text(encoding="utf-8").splitlines()]
    except OSError:
        return None
    if len(lines) < MIN_DEVTOOLS_LINES or not lines[0].isdigit():
        return None
    port = int(lines[0])
    return port if MIN_PORT <= port <= MAX_PORT and lines[1].startswith("/") else None


async def read_devtools_port(user_data_dir: Path, proc: asyncio.subprocess.Process) -> int:
    deadline = asyncio.get_running_loop().time() + DEVTOOLS_WAIT_SEC
    while asyncio.get_running_loop().time() < deadline:
        if (port := await asyncio.to_thread(_read_active_port_sync, user_data_dir)) is not None:
            return port
        if proc.returncode is not None:
            raise RuntimeError(f"Headless browser exited early (code={proc.returncode})")
        await asyncio.sleep(DEVTOOLS_POLL_INTERVAL_SEC)
    raise TimeoutError("Timed out waiting for browser DevToolsActivePort")


def _signal_pg_posix(pgid: int, sig: int) -> None:
    killpg = getattr(os, "killpg", None)
    if not callable(killpg) or pgid <= 0:
        return
    with suppress(ProcessLookupError, PermissionError, OSError):
        killpg(pgid, sig)


async def _terminate_windows_tree(proc: asyncio.subprocess.Process) -> None:
    if proc.returncode is not None:
        return
    devnull = asyncio.subprocess.DEVNULL
    cmd = ("taskkill", "/F", "/T", "/PID", str(proc.pid))
    try:
        killer = await asyncio.create_subprocess_exec(
            *cmd, stdin=devnull, stdout=devnull, stderr=devnull, creationflags=WIN_CREATE_NO_WINDOW
        )
    except OSError:
        with suppress(ProcessLookupError, OSError):
            proc.kill()
    else:
        try:
            await asyncio.wait_for(killer.wait(), timeout=PROC_WAIT_TIMEOUT_SEC)
        except TimeoutError:
            with suppress(ProcessLookupError, OSError):
                killer.kill()
            with suppress(OSError, TimeoutError):
                await asyncio.wait_for(killer.wait(), timeout=KILLER_REAP_TIMEOUT_SEC)
            with suppress(ProcessLookupError, OSError):
                proc.kill()
    with suppress(OSError, TimeoutError):
        await asyncio.wait_for(proc.wait(), timeout=PROC_WAIT_TIMEOUT_SEC)


async def terminate_browser_tree(proc: asyncio.subprocess.Process | None) -> None:
    if proc is None:
        return
    if os.name == "nt":
        await _terminate_windows_tree(proc)
        return
    sigkill = int(getattr(signal, "SIGKILL", signal.SIGTERM))
    if proc.returncode is None:
        _signal_pg_posix(proc.pid, signal.SIGTERM)
        with suppress(TimeoutError, OSError):
            await asyncio.wait_for(proc.wait(), timeout=SIGTERM_GRACE_SEC)
    # Always SIGKILL the full process group so renderer/GPU/crashpad children cannot survive.
    _signal_pg_posix(proc.pid, sigkill)
    if proc.returncode is None:
        with suppress(OSError, TimeoutError):
            await asyncio.wait_for(proc.wait(), timeout=PROC_WAIT_TIMEOUT_SEC)
