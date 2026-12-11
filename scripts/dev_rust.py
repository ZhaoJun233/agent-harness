"""Build the opt-in daemon before the frontend readiness timeout starts."""

from __future__ import annotations

import asyncio
import json
from pathlib import Path


async def build_daemon(cargo: str, root: Path, env: dict[str, str]) -> str:
    proc = await asyncio.create_subprocess_exec(
        cargo,
        "build",
        "--locked",
        "--bin",
        "lockbayd",
        "--message-format=json-render-diagnostics",
        cwd=root,
        env=env,
        stdout=asyncio.subprocess.PIPE,
    )
    try:
        stdout, _ = await proc.communicate()
    except BaseException:
        if proc.returncode is None:
            proc.kill()
        await asyncio.shield(proc.wait())
        raise
    if proc.returncode != 0:
        raise RuntimeError("lockbayd build failed")
    for line in stdout.splitlines():
        msg = json.loads(line)
        if msg.get("reason") == "compiler-artifact" and msg["target"]["name"] == "lockbayd":
            binary = msg.get("executable")
            if isinstance(binary, str):
                return binary
    raise RuntimeError("Cargo did not report a lockbayd executable")
