import asyncio
import json
import os
import sys
from pathlib import Path

import httpx
import pytest
from main import is_parent_alive_sync
from tests.lockbay_terminal import slot
from tests.worktree_fixtures import init_repo
from websockets.asyncio.client import ClientConnection

from core.git_ops import run_git
from models.schemas import TaskSpec

RUNNER = """\
import asyncio, os, sys
from pathlib import Path
key = os.environ['HARNESS_TASK_ID']
prompt = Path(os.environ['HARNESS_PROMPT_FILE']).read_text(encoding='utf-8')
name = prompt.splitlines()[0]
rounds = Path(name + '.rounds')
n = int(rounds.read_text()) + 1 if rounds.exists() else 1
rounds.write_text(str(n))
assert Path.cwd().name == key
if name == 'child': assert Path('parent.rounds').read_text() == '2'
if name == 'parent' and n == 2: assert 'VERIFY-RETRY' in prompt
if name == 'asset':
    assert Path('.harness/design-notes/dn-0123456789ab.md').read_text() == 'fixture note'
if name == 'release':
    import time
    print('READY-TO-EXIT', flush=True)
    while not Path('release-now').is_file(): time.sleep(0.02)
if name in ('wait', 'tail'):
    async def hold():
        sleeper = 'import time; time.sleep(60)'
        kid = await asyncio.create_subprocess_exec(sys.executable, '-c', sleeper)
        Path('pids').write_text(str(os.getpid()) + ' ' + str(kid.pid))
        if name == 'tail':
            while not Path('send-tail').is_file(): await asyncio.sleep(0.02)
            print('buffered-tail', flush=True)
        await kid.wait()
    asyncio.run(hold())
Path('.env.fixture').write_text('synthetic private fixture')
print('RAN:' + name + ':' + str(n), flush=True)
"""
VERIFY = """\
from pathlib import Path
ok = Path('parent.rounds').read_text() == '2'
print('VERIFY-OK' if ok else 'VERIFY-RETRY', flush=True)
raise SystemExit(0 if ok else 1)
"""
SLOW = """\
import asyncio, os, sys
from pathlib import Path
async def slow():
    kid = await asyncio.create_subprocess_exec(sys.executable, '-c', 'import time; time.sleep(60)')
    Path('verify-pids').write_text(str(os.getpid()) + ' ' + str(kid.pid))
    print('VERIFY-STARTED', flush=True)
    await kid.wait()
asyncio.run(slow())
"""


async def setup_repo(repo: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv(
        "PATH", os.pathsep.join((str(Path(sys.executable).parent), os.environ["PATH"]))
    )
    await init_repo(repo)
    for name, script in (("runner.py", RUNNER), ("verify.py", VERIFY), ("slow.py", SLOW)):
        await asyncio.to_thread((repo / name).write_text, script, "utf-8")
    await run_git(repo, ("add", "runner.py", "verify.py", "slow.py"))
    await run_git(repo, ("commit", "-m", "local scheduler fixtures"))


def config(agents: tuple[str, ...] = ("a", "b")) -> dict[str, object]:
    return {
        "agent_ids": list(agents),
        "preset_id": "custom",
        "custom_cmd": "python -u runner.py",
        "auto_fix": True,
        "task_timeout_sec": 30,
        "verify_timeout_sec": 10,
    }


async def create(c: httpx.AsyncClient, name: str, **extra: object) -> TaskSpec:
    r = await c.post("tasks", json={"title": name, "prompt": name, **extra})
    assert r.status_code == 200, r.text
    return TaskSpec.model_validate(r.json())


async def task(c: httpx.AsyncClient, key: str, status: str) -> TaskSpec:
    async with asyncio.timeout(30):
        while True:
            rows = [TaskSpec.model_validate(t) for t in (await c.get("tasks")).json()]
            row = next(t for t in rows if t.task_id == key)
            if row.status == status:
                return row
            assert row.status != "FAILED", row.summary_result
            await asyncio.sleep(0.03)


async def transitions(ws: ClientConnection, ids: set[str]) -> dict[str, list[str]]:
    result: dict[str, list[str]] = {key: [] for key in ids}
    async with asyncio.timeout(35):
        while not all(seq and seq[-1] in {"COMPLETED", "FAILED"} for seq in result.values()):
            evt = json.loads(await ws.recv())
            if evt["type"] == "task_updated":
                t = TaskSpec.model_validate(evt["payload"])
                if t.task_id in result:
                    result[t.task_id].append(t.status.value)
                    assert t.status != "FAILED", t.summary_result
    return result


async def children(c: httpx.AsyncClient, aid: str) -> tuple[Path, list[int]]:
    active = await slot(c, "RUNNING", aid)
    assert active.worktree_path
    path = Path(active.worktree_path)
    async with asyncio.timeout(12):
        while True:
            try:
                value = await asyncio.to_thread((path / "pids").read_text)
                ids = [int(n) for n in value.split()]
                if len(ids) == 2:
                    assert all(is_parent_alive_sync(n) for n in ids)
                    return path, ids
            except FileNotFoundError:
                pass
            await asyncio.sleep(0.02)


async def not_alive(ids: list[int]) -> None:
    async with asyncio.timeout(8):
        while True:
            if not any(is_parent_alive_sync(n) for n in ids):
                return
            await asyncio.sleep(0.025)
