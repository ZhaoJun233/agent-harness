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
