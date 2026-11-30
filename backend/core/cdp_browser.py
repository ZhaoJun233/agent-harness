"""本机 Edge/Chrome/Chromium 探测、无头进程树启停与 DevTools 端口读取。"""

from __future__ import annotations

import asyncio
import os
import signal
import sys
from collections.abc import Sequence
from contextlib import suppress
from dataclasses import dataclass
from pathlib import Path

from pydantic import BaseModel, ConfigDict

from core.cdp_helpers import cleanup_temp_dir as cleanup_temp_dir
from core.cdp_helpers import create_temp_user_data_dir as create_temp_user_data_dir
from core.win_job import WinJobObject, create_win_job
from models.preview import CdpStatusResponse

WIN_NEW_PROCESS_GROUP, WIN_CREATE_NO_WINDOW = 0x00000200, 0x08000000
DEVTOOLS_POLL_INTERVAL_SEC, DEVTOOLS_WAIT_SEC = 0.05, 8.0
SIGTERM_GRACE_SEC, PROC_WAIT_TIMEOUT_SEC = 0.3, 3.0
MIN_PORT, MAX_PORT, MIN_DEVTOOLS_LINES = 1, 65535, 2

WIN_BROWSER_CANDIDATES: tuple[tuple[str, tuple[str, ...], str], ...] = (
    ("Microsoft Edge", ("msedge", "msedge.exe"), "Microsoft/Edge/Application/msedge.exe"),
    ("Google Chrome", ("chrome", "chrome.exe"), "Google/Chrome/Application/chrome.exe"),
    ("Chromium", ("chromium", "chromium.exe"), "Chromium/Application/chrome.exe"),
)
WIN_ROOT_ENV_VARS: tuple[str, ...] = ("ProgramFiles", "ProgramFiles(x86)", "LocalAppData")
MAC_BROWSER_CANDIDATES: tuple[tuple[str, tuple[str, ...]], ...] = (
    ("Microsoft Edge", ("microsoft-edge",)),
    ("Google Chrome", ("google-chrome",)),
    ("Chromium", ("chromium",)),
)
LINUX_BROWSER_CANDIDATES: tuple[tuple[str, str], ...] = (
    ("Google Chrome", "google-chrome"),
    ("Google Chrome", "google-chrome-stable"),
    ("Microsoft Edge", "microsoft-edge"),
    ("Microsoft Edge", "microsoft-edge-stable"),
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


def _iter_safe_path_dirs() -> list[Path]:
    cwd_norm = os.path.normcase(str(Path.cwd().resolve()))
    dirs: list[Path] = []
    for raw_entry in os.environ.get("PATH", "").split(os.pathsep):
        entry = raw_entry.strip().strip('"')
        if not entry or entry in {".", "./", ".\\"}:
            continue
        with suppress(OSError):
            dir_path = Path(entry).resolve()
            if os.path.normcase(str(dir_path)) != cwd_norm and dir_path.is_dir():
                dirs.append(dir_path)
    return dirs


def _first_posix_exec(commands: Sequence[str]) -> str | None:
    for cmd in commands:
        for dir_path in _iter_safe_path_dirs():
            candidate = dir_path / cmd
            if candidate.is_file() and os.access(candidate, os.X_OK):
                # Keep symlink basename so snap/wrapper argv[0] dispatch remains intact.
                return os.path.abspath(candidate)
    return None


def _first_windows_path_exe(commands: Sequence[str]) -> str | None:
    exe_names = [cmd if cmd.lower().endswith(".exe") else f"{cmd}.exe" for cmd in commands]
    for dir_path in _iter_safe_path_dirs():
        for exe_name in exe_names:
            candidate = dir_path / exe_name
            if candidate.is_file() and candidate.suffix.lower() == ".exe":
                return str(candidate.resolve())
    return None


def _detect_windows_browser_sync() -> BrowserBinary | None:
    roots = [Path(val) for key in WIN_ROOT_ENV_VARS if (val := os.environ.get(key))]
    for name, _cmds, rel_exe in WIN_BROWSER_CANDIDATES:
        for root in roots:
            candidate = root / rel_exe
            if candidate.is_file() and candidate.suffix.lower() == ".exe":
                return BrowserBinary(name=name, path=str(candidate.resolve()))
    for name, cmds, _rel_exe in WIN_BROWSER_CANDIDATES:
        if found := _first_windows_path_exe(cmds):
            return BrowserBinary(name=name, path=found)
    return None


def _detect_macos_browser_sync() -> BrowserBinary | None:
    for name, cmds in MAC_BROWSER_CANDIDATES:
        candidate = Path(f"/Applications/{name}.app/Contents/MacOS/{name}")
        if candidate.is_file():
            return BrowserBinary(name=name, path=str(candidate))
        if found := _first_posix_exec(cmds):
            return BrowserBinary(name=name, path=found)
    return None


def _detect_linux_browser_sync() -> BrowserBinary | None:
    for name, cmd in LINUX_BROWSER_CANDIDATES:
        if found := _first_posix_exec((cmd,)):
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


@dataclass(frozen=True)
class BrowserProcess:
    process: asyncio.subprocess.Process
    job: WinJobObject | None = None


async def launch_headless_browser(binary: BrowserBinary, user_data_dir: Path) -> BrowserProcess:
    linux_args = ("--disable-dev-shm-usage",) if sys.platform.startswith("linux") else ()
    args = (*HEADLESS_BASE_ARGS, *linux_args, f"--user-data-dir={user_data_dir}", "about:blank")
    devnull = asyncio.subprocess.DEVNULL
    if sys.platform == "win32":
        return await launch_windows_tree((binary.path, *args))
    return BrowserProcess(
        await asyncio.create_subprocess_exec(
            binary.path,
            *args,
            stdin=devnull,
            stdout=devnull,
            stderr=devnull,
            start_new_session=True,
        )
    )


async def launch_windows_tree(argv: Sequence[str]) -> BrowserProcess:
    job = create_win_job()
    devnull = asyncio.subprocess.DEVNULL
    proc: asyncio.subprocess.Process | None = None
    spawn = asyncio.create_task(
        asyncio.create_subprocess_exec(
            *argv,
            stdin=devnull,
            stdout=devnull,
            stderr=devnull,
            creationflags=WIN_NEW_PROCESS_GROUP | WIN_CREATE_NO_WINDOW | 0x00000004,
        )
    )
    try:
        await asyncio.shield(spawn)
        proc = spawn.result()
        job.assign_and_resume(proc.pid)
        return BrowserProcess(proc, job)
    except BaseException:
        job.terminate_and_close()
        if proc is None:
            with suppress(Exception):
                proc = await spawn
        if proc is not None and proc.returncode is None:
            with suppress(ProcessLookupError):
                proc.kill()
            await proc.wait()
        raise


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


async def terminate_browser_tree(browser: BrowserProcess | None) -> None:
    if browser is None:
        return
    proc = browser.process
    if browser.job is not None:
        browser.job.terminate_and_close()
        await proc.wait()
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
