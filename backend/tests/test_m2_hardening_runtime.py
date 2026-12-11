"""M2 并发竞态、ConPTY 心跳过滤、Win32 句柄看门狗、工作区原子切换与状态同步回归测试。"""

from __future__ import annotations

import asyncio
import json
import sys
from pathlib import Path

from httpx import ASGITransport, AsyncClient
from main import create_app, is_parent_alive_sync
from starlette.testclient import TestClient

from core.git_ops import git_commit_args, run_git
from core.pty_adapter import read_pty_chunk_sync
from core.runtime import WorkspaceRuntime
from core.terminal_hub import SessionBinding
from core.workspace_registry import WorkspaceRegistry, get_session_or_404
from core.worktree_env import ungraft_worktree_env
from db.blackboard import BlackboardDB
from models.errors import ErrorCode, HarnessError
from models.requests import CreateTaskRequest, RetryTaskRequest, TaskPatch
from models.schemas import AgentSlotState, AgentStatus, TaskStatus
from models.ws import TaskUpdatedEvent


class _FakeRaw:
    def __init__(self) -> None:
        self._reads = ["0011Ignore", "hello0011Ignoreworld", ""]
        self._alive_calls = 0
        self.isalive = self._check_alive

    @property
    def pid(self) -> int:
        return 1234

    @property
    def exitstatus(self) -> int | None:
        return 0

    def _check_alive(self) -> bool:
        self._alive_calls += 1
        return self._alive_calls <= 2

    def read(self, size: int = 1024) -> str:
        _ = size
        return self._reads.pop(0) if self._reads else ""

    def write(self, s: str) -> object:
        _ = s
        return 0

    def setwinsize(self, rows: int, cols: int) -> None:
        _ = (rows, cols)

    def wait(self) -> int:
        return 0

    def close(self, force: bool = True) -> None:
        _ = force


async def _init_repo(repo: Path) -> None:
    await asyncio.to_thread(repo.mkdir, parents=True, exist_ok=True)
    await asyncio.to_thread((repo / "base.txt").write_text, "seed\n", "utf-8")
    await run_git(repo, ("init", "-b", "main"))
    await run_git(repo, ("config", "user.name", "Test"))
    await run_git(repo, ("config", "user.email", "t@local"))
    await run_git(repo, ("add", "-A"))
    identity = await git_commit_args(repo)
    await run_git(repo, (*identity, "commit", "-m", "seed"))


def test_pty_keepalive_ignore_filter_and_parent_pid_check() -> None:
    fake = _FakeRaw()
    out = read_pty_chunk_sync(fake, 1024)
    if sys.platform == "win32":
        assert out == "helloworld"
    else:
        assert out == "0011Ignore"
    assert is_parent_alive_sync(-1) is False


async def test_atomic_switch_workspace_and_orphan_task_recovery(tmp_path: Path) -> None:
    repo_a = tmp_path / "repo_a"
    repo_b = tmp_path / "repo_b"
    await _init_repo(repo_a)
    await _init_repo(repo_b)

    rt = WorkspaceRuntime(repo_a)
    await rt.startup()
    try:
        t1 = await rt.board.create_task(CreateTaskRequest(title="Orphan", prompt="run"))
        async with BlackboardDB(repo_a / ".harness" / "blackboard.db") as db:
            await db.update_task(t1.task_id, TaskPatch(status=TaskStatus.RUNNING))
        await rt.terminal_hub.publish_output("agent-1", "SECRET_REPO_A\n")

        try:
            await rt.switch_workspace(tmp_path / "nonexistent")
            raise AssertionError("Expected VALIDATION_ERROR")
        except HarnessError as exc:
            assert exc.code == ErrorCode.VALIDATION_ERROR

        assert len(await rt.board.list_tasks()) == 1
        await rt.switch_workspace(repo_b)
        snap, unsub = rt.terminal_hub.subscribe("agent-1", lambda _c: asyncio.sleep(0))
        unsub()
        assert "SECRET_REPO_A" not in snap
    finally:
        await rt.shutdown()

    rt2 = WorkspaceRuntime(repo_a)
    await rt2.startup()
    try:
        recovered = [t for t in await rt2.board.list_tasks() if t.task_id == t1.task_id][0]
        assert recovered.status == TaskStatus.FAILED
    finally:
        await rt2.shutdown()


async def test_merged_parent_cleanup_env_traversal_and_concurrent_retry(tmp_path: Path) -> None:
    repo = tmp_path / "repo"
    await _init_repo(repo)
    rt = WorkspaceRuntime(repo)
    await rt.startup()
    try:
        host_secret = repo / ".env"
        await asyncio.to_thread(host_secret.write_text, "SECRET=1\n", "utf-8")
        wt = await rt.worktree.create_worktree("evil")
        manifest = repo / ".harness" / "env-links" / "evil.json"
        await asyncio.to_thread(
            manifest.write_text,
            '{"worktree_id":"evil","links":[],"copied_files":["../../../.env"]}',
            "utf-8",
        )
        await ungraft_worktree_env(repo, "evil", Path(wt.worktree_path), remove_manifest=True)
        assert host_secret.is_file()

        parent = await rt.board.create_task(CreateTaskRequest(title="Parent", prompt="p"))
        await rt.board.create_task(
            CreateTaskRequest(title="Child", prompt="c", depends_on=(parent.task_id,))
        )
        p_wt = await rt.worktree.create_worktree(parent.task_id)
        await asyncio.to_thread(
            (Path(p_wt.worktree_path) / "feat.txt").write_text, "done\n", "utf-8"
        )
        async with BlackboardDB(repo / ".harness" / "blackboard.db") as db:
            await db.update_task(
                parent.task_id,
                TaskPatch(
                    status=TaskStatus.COMPLETED,
                    worktree_id=p_wt.worktree_id,
                    worktree_path=p_wt.worktree_path,
                ),
            )
            merge_res = await rt.worktree.merge_worktree(parent.task_id)
            assert merge_res.merged is True
            rm_res = await rt.remove_worktree(parent.task_id)
            assert rm_res.removed is True

            fail_t = await rt.board.create_task(CreateTaskRequest(title="RetryRace", prompt="p"))
            await db.update_task(fail_t.task_id, TaskPatch(status=TaskStatus.FAILED))
        r1, r2 = await asyncio.gather(
            rt.board.retry_task(fail_t.task_id, RetryTaskRequest(prompt="p2")),
            rt.board.retry_task(fail_t.task_id, RetryTaskRequest(prompt="p3")),
            return_exceptions=True,
        )
        oks = [x for x in (r1, r2) if not isinstance(x, BaseException)]
        errs = [x for x in (r1, r2) if isinstance(x, HarnessError)]
        assert len(oks) == 1 and len(errs) == 1 and errs[0].code == ErrorCode.CONFLICT
    finally:
        await rt.shutdown()


async def test_waiting_approval_status_sync_and_ws_unsubscribe(tmp_path: Path) -> None:
    repo = tmp_path / "repo"
    await _init_repo(repo)
    app = create_app(repo, allow_dev_origin=True)
    ui_headers = {"X-Harness-Client": "desktop-ui"}
    hook_headers = {"X-Harness-Client": "cli-hook"}

    async with (
        app.router.lifespan_context(app),
        AsyncClient(transport=ASGITransport(app=app), base_url="http://127.0.0.1") as client,
    ):
        reg: WorkspaceRegistry = app.state.registry
        ws = reg.active_workspace_id
        assert ws is not None
        sess = get_session_or_404(reg, ws)
        task = await sess.board.create_task(CreateTaskRequest(title="PauseCheck", prompt="p"))
        async with BlackboardDB(repo / ".harness" / "blackboard.db") as db:
            await db.update_task(task.task_id, TaskPatch(status=TaskStatus.RUNNING))
        await sess.slots.update_slot(
            AgentSlotState(
                agent_id="agent-1", status=AgentStatus.RUNNING, current_task_id=task.task_id
            )
        )
        waiting = asyncio.Event()

        async def observe(raw: str) -> None:
            if json.loads(raw).get("type") == "task_updated":
                update = TaskUpdatedEvent.model_validate_json(raw).payload
                if update.task_id == task.task_id and update.status == TaskStatus.WAITING_APPROVAL:
                    waiting.set()

        unsubscribe = reg.events.subscribe(observe)
        check_fut = asyncio.create_task(
            client.post(
                "/api/policy/check",
                headers=hook_headers,
                json={
                    "agent_id": "agent-1",
                    "task_id": task.task_id,
                    "command": "git push origin main",
                    "cwd": str(repo),
                },
            )
        )
        await asyncio.wait_for(waiting.wait(), 5)
        unsubscribe()
        tasks_mid = await sess.board.list_tasks()
        mid_st = [t for t in tasks_mid if t.task_id == task.task_id][0].status
        assert mid_st == TaskStatus.WAITING_APPROVAL
        pending = (await client.get(f"/api/workspaces/{ws}/approvals", headers=ui_headers)).json()
        await client.post(
            f"/api/workspaces/{ws}/approvals/{pending[0]['request_id']}",
            headers=ui_headers,
            json={"approved": True},
        )
        await check_fut
        tasks_end = await sess.board.list_tasks()
        assert [t for t in tasks_end if t.task_id == task.task_id][0].status == TaskStatus.RUNNING

    with TestClient(app) as tc:
        reg2: WorkspaceRegistry = app.state.registry
        ws2 = reg2.active_workspace_id
        assert ws2 is not None
        sess2 = get_session_or_404(reg2, ws2)
        with tc.websocket_connect(
            f"/ws/terminal/{ws2}/agent-1", headers={"origin": "http://localhost:5173"}
        ):
            pass
        await sess2.terminal_hub.publish_output("agent-1", "probe")
        snap, unsub = sess2.terminal_hub.subscribe("agent-1", lambda _c: asyncio.sleep(0))
        unsub()
        assert "probe" in snap
        sess2.terminal_hub.bind_session(
            SessionBinding(agent_id="agent-1", workspace_root=repo), None
        )
