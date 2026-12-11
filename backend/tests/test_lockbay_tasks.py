"""Real-loopback differential tests for the 5 SQLite task board and log REST endpoints."""

from __future__ import annotations

import asyncio
import json
from dataclasses import dataclass
from pathlib import Path
from typing import Any, cast

import httpx
import pytest
from tests.lockbay_servers import workspace_lane
from tests.worktree_fixtures import init_repo
from websockets.asyncio.client import ClientConnection

from core.git_ops import run_git
from core.open_workspaces_store import compute_workspace_id
from core.worktree import WorktreeManager
from db.blackboard import BlackboardDB
from models.requests import DeleteTaskResponse, TaskLogResponse, TaskPatch
from models.schemas import TaskSpec, TaskStatus
from models.ws import TaskDeletedEvent, TaskUpdatedEvent


def _write_bytes(path: Path, data: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)


def _norm_item(k: str, v: object, ids: dict[str, str]) -> object:
    if k in {"created_at", "updated_at"} and isinstance(v, str):
        return "<ts>"
    if k == "task_id" and isinstance(v, str):
        return ids.get(v, v)
    if k == "depends_on" and isinstance(v, list):
        return [ids.get(str(d), str(d)) for d in cast(list[object], v)]
    if k == "message" and isinstance(v, str):
        for real, alias in ids.items():
            v = v.replace(real, alias)
        return v
    return _norm(v, ids)


def _norm(value: object, ids: dict[str, str]) -> object:
    if isinstance(value, list | tuple):
        return [_norm(v, ids) for v in cast(list[object], value)]
    if isinstance(value, dict):
        return {k: _norm_item(k, v, ids) for k, v in cast(dict[str, object], value).items()}
    return value


@dataclass
class _Ctx:
    lane: str
    repo: Path
    ws_id: str
    head: str
    c: httpx.AsyncClient
    ws: ClientConnection
    ids: dict[str, str]
    log: list[object]

    def rec(self, res: httpx.Response, expected: int, *, check_msg: bool = True) -> Any:
        assert res.status_code == expected, (self.lane, res.url, res.status_code, res.text)
        body: Any = res.json()
        self.log.append(_norm((expected, body if check_msg else {"code": body["code"]}), self.ids))
        return body

    async def patch(self, task_id: str, patch: TaskPatch) -> None:
        async with BlackboardDB(self.repo / ".harness/blackboard.db") as db:
            await db.update_task(task_id, patch)

    async def create_task(self, body: dict[str, object], alias: str) -> TaskSpec:
        res = await self.c.post("tasks", json=body)
        assert res.status_code == 200, res.text
        spec = TaskSpec.model_validate(res.json())
        self.ids[spec.task_id] = alias
        self.log.append(_norm((200, res.json()), self.ids))
        ev = TaskUpdatedEvent.model_validate_json(await asyncio.wait_for(self.ws.recv(), 5))
        assert ev.workspace_id == self.ws_id and ev.payload == spec
        return spec


async def _phase_create(ctx: _Ctx) -> tuple[str, str, str]:
    ctx.rec(await ctx.c.get("tasks"), 200)
    note = ".harness/design-notes/dn-0123456789ab.md"
    shot = ".harness/design-captures/cap-abcdef012345.png"
    bad_bodies: tuple[dict[str, object], ...] = (
        {},
        {"title": "   ", "prompt": "ok"},
        {"title": "t", "prompt": ""},
        {"title": "t", "prompt": "p", "depends_on": ["CoN"]},
        {"title": "t", "prompt": "p", "design_assets": {"note": "../bad.md"}},
        {"title": "t", "prompt": "p", "design_assets": {"note": note, "x": 1}},
    )
    for bad in bad_bodies:
        ctx.rec(await ctx.c.post("tasks", json=bad), 400, check_msg=False)
    ctx.rec(
        await ctx.c.post("tasks", json={"title": "t", "prompt": "p", "depends_on": ["no-dep"]}), 400
    )
    for cmd in ("rm -rf /", "sh -c 'rm -rf /'", "env FOO=1 r^m -rf /", 'cmd /c "format C:"'):
        ctx.rec(
            await ctx.c.post("tasks", json={"title": "t", "prompt": "p", "verify_cmd": cmd}), 403
        )
    p1 = await ctx.create_task(
        {
            "title": "Parent",
            "prompt": "build base",
            "verify_cmd": "pytest -q",
            "design_assets": {"note": note, "screenshot": shot},
        },
        "<t1>",
    )
    t2 = await ctx.create_task(
        {"title": "Child", "prompt": "follow", "depends_on": [p1.task_id, p1.task_id]}, "<t2>"
    )
    ctx.rec(await ctx.c.get("tasks"), 200)
    ctx.rec(await ctx.c.post(f"tasks/{p1.task_id}/retry"), 409)
    ctx.rec(await ctx.c.post("tasks/missing-id/retry"), 404)
    ctx.rec(await ctx.c.post("tasks/CoN/retry"), 400, check_msg=False)
    ctx.rec(await ctx.c.delete(f"tasks/{p1.task_id}"), 409)
    await ctx.patch(t2.task_id, TaskPatch(status=TaskStatus.COMPLETED))
    ctx.rec(
        await ctx.c.post(
            "tasks", json={"title": "NeedsSnap", "prompt": "p", "depends_on": [t2.task_id]}
        ),
        409,
    )
    await ctx.patch(t2.task_id, TaskPatch(snapshot_commit=ctx.head))
    t3 = await ctx.create_task(
        {"title": "AfterSnap", "prompt": "p", "depends_on": [t2.task_id]}, "<t3>"
    )
    return p1.task_id, t2.task_id, t3.task_id


async def _phase_logs_and_retry(ctx: _Ctx, p1: str, t3: str) -> Path:
    TaskLogResponse.model_validate(ctx.rec(await ctx.c.get(f"tasks/{p1}/log"), 200))
    ctx.rec(await ctx.c.get("tasks/missing-id/log"), 404)
    log_path = ctx.repo / ".harness/logs" / f"{p1}.log"
    await asyncio.to_thread(_write_bytes, log_path, b"\x1b]0;t\x07\x1b[32mok\x1b[0m\r\nold\rnew\n")
    assert (
        TaskLogResponse.model_validate(ctx.rec(await ctx.c.get(f"tasks/{p1}/log"), 200)).log
        == "ok\nold\nnew\n"
    )
    big = b"DROP_HEAD\n" + (b"a" * (520 * 1024)) + b"\n\x1b[31mTAIL\x1b[0m\r\nold\rnew\n"
    await asyncio.to_thread(_write_bytes, log_path, big)
    TaskLogResponse.model_validate(ctx.rec(await ctx.c.get(f"tasks/{p1}/log"), 200))

    wt = await WorktreeManager(ctx.repo).create_worktree(p1)
    await ctx.patch(
        p1,
        TaskPatch(
            status=TaskStatus.FAILED,
            assigned_agent_id="agent-1",
            worktree_id=p1,
            worktree_path=wt.worktree_path,
            base_commit=ctx.head,
            snapshot_commit=ctx.head,
            attempt_count=2,
            summary_result="boom",
        ),
    )
    await ctx.patch(t3, TaskPatch(status=TaskStatus.RUNNING))
    ctx.rec(await ctx.c.delete(f"tasks/{t3}"), 409)
    ctx.rec(await ctx.c.post(f"tasks/{p1}/retry", json={"verify_cmd": "rm -rf /"}), 403)
    r1 = ctx.rec(await ctx.c.post(f"tasks/{p1}/retry"), 200)
    assert r1["verify_cmd"] == "pytest -q" and r1["attempt_count"] == 2
    assert not await asyncio.to_thread(Path(wt.worktree_path).exists)
    ev_r1 = TaskUpdatedEvent.model_validate_json(await asyncio.wait_for(ctx.ws.recv(), 5))
    assert ev_r1.payload.task_id == p1 and ev_r1.payload.status == TaskStatus.PENDING
    await ctx.patch(p1, TaskPatch(status=TaskStatus.FAILED))
    r2 = ctx.rec(
        await ctx.c.post(f"tasks/{p1}/retry", json={"verify_cmd": "  pytest -k ok  "}), 200
    )
    assert r2["verify_cmd"] == "pytest -k ok"
    await asyncio.wait_for(ctx.ws.recv(), 5)
    await ctx.patch(p1, TaskPatch(status=TaskStatus.FAILED))
    r3 = ctx.rec(
        await ctx.c.post(f"tasks/{p1}/retry", json={"prompt": "retry2", "verify_cmd": " "}), 200
    )
    assert r3["verify_cmd"] is None and r3["prompt"] == "retry2"
    await asyncio.wait_for(ctx.ws.recv(), 5)
    return log_path


async def _phase_delete(ctx: _Ctx, p1: str, log_path: Path) -> None:
    prompt_path = ctx.repo / ".harness/prompts" / f"{p1}.md"
    await asyncio.to_thread(_write_bytes, prompt_path, b"# prompt\n")
    wt2 = await WorktreeManager(ctx.repo).create_worktree(p1)
    await ctx.patch(p1, TaskPatch(worktree_id=p1, worktree_path=wt2.worktree_path))
    DeleteTaskResponse.model_validate(ctx.rec(await ctx.c.delete(f"tasks/{p1}"), 200))
    assert not await asyncio.to_thread(Path(wt2.worktree_path).exists)
    assert not await asyncio.to_thread(log_path.exists)
    assert not await asyncio.to_thread(prompt_path.exists)
    ev_unbind = json.loads(await asyncio.wait_for(ctx.ws.recv(), 5))
    ev_del = TaskDeletedEvent.model_validate_json(await asyncio.wait_for(ctx.ws.recv(), 5))
    assert ev_unbind["type"] == "task_updated" and ev_unbind["payload"]["worktree_id"] is None
    assert ev_del.workspace_id == ctx.ws_id and ev_del.payload.task_id == p1
    ctx.rec(await ctx.c.delete("tasks/missing-id"), 404)


async def test_task_board_and_logs_parity_over_real_http_and_ws(tmp_path: Path) -> None:
    results: list[list[object]] = []
    for lane in ("python", "rust"):
        repo = tmp_path / lane / "repo"
        await init_repo(repo)
        head = (await run_git(repo, ("rev-parse", "HEAD")))[1].strip()
        async with workspace_lane(lane, repo, tmp_path / f"{lane}-state") as (c, ws):
            ctx = _Ctx(lane, repo, compute_workspace_id(repo), head, c, ws, {}, [])
            p1, _, t3 = await _phase_create(ctx)
            log_path = await _phase_logs_and_retry(ctx, p1, t3)
            await _phase_delete(ctx, p1, log_path)
            results.append(ctx.log)
    assert results[1] == results[0]


@pytest.mark.parametrize("lane", ["python", "rust"])
async def test_task_retry_and_delete_concurrency(tmp_path: Path, lane: str) -> None:
    repo = tmp_path / "repo"
    await init_repo(repo)
    async with workspace_lane(lane, repo, tmp_path / "state") as (c, _):
        tid = (await c.post("tasks", json={"title": "Race", "prompt": "p"})).json()["task_id"]
        async with BlackboardDB(repo / ".harness/blackboard.db") as db:
            await db.update_task(tid, TaskPatch(status=TaskStatus.FAILED))
        retries = await asyncio.gather(c.post(f"tasks/{tid}/retry"), c.post(f"tasks/{tid}/retry"))
        assert sorted(r.status_code for r in retries) == [200, 409]
        deletes = await asyncio.gather(c.delete(f"tasks/{tid}"), c.delete(f"tasks/{tid}"))
        assert sorted(r.status_code for r in deletes) == [200, 404]
