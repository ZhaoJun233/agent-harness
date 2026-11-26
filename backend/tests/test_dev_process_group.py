from __future__ import annotations

import asyncio
import importlib.util
import os
import signal
import socket
import sys
from contextlib import suppress
from pathlib import Path
from unittest import skipIf

DEV_PATH = Path(__file__).resolve().parents[2] / "scripts" / "dev.py"
FORK_LISTENER = """
import os, signal, socket, sys, time
if os.fork():
    if sys.argv[1] == 'wait':
        time.sleep(15)
else:
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
    with socket.create_server(('127.0.0.1', 0)) as listener:
        print(listener.getsockname()[1], flush=True)
        os.close(1)
        time.sleep(15)
"""


async def _check_stop(leader: str) -> None:
    spec = importlib.util.spec_from_file_location("dev", DEV_PATH)
    assert spec and spec.loader
    dev = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(dev)
    proc = await asyncio.create_subprocess_exec(
        sys.executable,
        "-c",
        FORK_LISTENER,
        leader,
        start_new_session=True,
        stdout=asyncio.subprocess.PIPE,
    )
    try:
        assert proc.stdout is not None
        port = int(await asyncio.wait_for(proc.stdout.readline(), 5))
        if leader == "exit":
            await asyncio.wait_for(proc.wait(), 5)
        await dev._terminate_tree(proc)
        async with asyncio.timeout(1):
            while True:
                try:
                    with socket.create_server(("127.0.0.1", port)):
                        break
                except OSError:
                    await asyncio.sleep(0.01)
    finally:
        if sys.platform != "win32":
            with suppress(ProcessLookupError):
                os.killpg(proc.pid, signal.SIGKILL)
        await proc.wait()


@skipIf(os.name == "nt", "POSIX process groups")
def test_dev_stop_releases_descendant_listener() -> None:
    asyncio.run(_check_stop("wait"))


@skipIf(os.name == "nt", "POSIX process groups")
def test_dev_stop_after_leader_exit_releases_descendant_listener() -> None:
    asyncio.run(_check_stop("exit"))


WIN_SPAWN_LISTENER = """
import socket, subprocess, sys, time
if len(sys.argv) == 3 and sys.argv[1] == "child":
    with socket.create_server(("127.0.0.1", 0)) as listener:
        open(sys.argv[2], "w", encoding="utf-8").write(str(listener.getsockname()[1]))
        time.sleep(20)
else:
    subprocess.Popen([sys.executable, "-c", sys.argv[1], "child", sys.argv[2]])
    if sys.argv[3] == "wait":
        time.sleep(20)
"""


def _read_port_sync(port_file: Path) -> int | None:
    if not port_file.is_file():
        return None
    raw = port_file.read_text(encoding="utf-8").strip()
    return int(raw) if raw else None


async def _wait_for_port_file(port_file: Path) -> int:
    for _ in range(250):
        port = await asyncio.to_thread(_read_port_sync, port_file)
        if port is not None:
            return port
        await asyncio.sleep(0.02)
    raise TimeoutError("Timed out waiting for child port file")


async def _check_win_stop(leader: str, tmp_path: Path) -> None:
    spec = importlib.util.spec_from_file_location("dev", DEV_PATH)
    assert spec and spec.loader
    dev = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(dev)
    port_file = tmp_path / f"port_{leader}.txt"
    proc, job = await dev._spawn(
        [sys.executable, "-c", WIN_SPAWN_LISTENER, WIN_SPAWN_LISTENER, str(port_file), leader],
        tmp_path,
        os.environ,
    )
    assert job is not None
    try:
        port = await _wait_for_port_file(port_file)
        if leader == "exit":
            assert await asyncio.wait_for(proc.wait(), 5) == 0
        await dev._terminate_tree(proc, job)
        async with asyncio.timeout(2):
            while True:
                try:
                    with socket.create_server(("127.0.0.1", port)):
                        break
                except OSError:
                    await asyncio.sleep(0.02)
    finally:
        await dev._terminate_tree(proc, job)


@skipIf(os.name != "nt", "Windows Job Objects")
def test_win_dev_stop_releases_descendant_listener(tmp_path: Path) -> None:
    asyncio.run(_check_win_stop("wait", tmp_path))


@skipIf(os.name != "nt", "Windows Job Objects")
def test_win_dev_stop_after_leader_exit_releases_descendant_listener(tmp_path: Path) -> None:
    asyncio.run(_check_win_stop("exit", tmp_path))
