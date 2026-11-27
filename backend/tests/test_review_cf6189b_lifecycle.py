"""复审 cf6189b 取消回滚、会话占位、验收拒绝分流与最近仓库持久化测试（S05, S06, S11）。"""

from __future__ import annotations

import asyncio
import sys
from pathlib import Path

import pytest

from core.events import EventBus
from core.exec_gate import needs_autofix
from core.git_ops import run_git
from core.policy import PolicyProxy
from core.pty_runner import PtyRunner, PtyRunResult, PtyRunSpec
from core.runtime import WorkspaceRuntime
from core.task_executor import TaskExecContext, execute_claimed_task
from core.terminal_hub import SessionBinding, TerminalHub
from core.worktree import WorktreeManager
from db.blackboard import BlackboardDB
from models.errors import ErrorCode, HarnessError
from models.requests import CreateTaskRequest, StartAgentRequest, TaskPatch
from models.schemas import AgentSlotState, CliPresetId, OrchestratorConfig, TaskStatus


async def _init_repo(repo: Path) -> None:
    await asyncio.to_thread(repo.mkdir, parents=True, exist_ok=True)
    await run_git(repo, ("init", "-b", "main"))
    await run_git(repo, ("config", "user.name", "Test"))
    await run_git(repo, ("config", "user.email", "t@local"))
    await asyncio.to_thread((repo / "README.md").write_text, "base\n", "utf-8")
    await run_git(repo, ("add", "README.md"))
    await run_git(repo, ("commit", "-m", "init"))


async def test_s05_cancel_before_db_persist_rolls_back_worktree(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    repo = tmp_path / "repo"
    await _init_repo(repo)
    events = EventBus()
    policy = PolicyProxy(events)
    hub = TerminalHub(policy)
    worktrees = WorktreeManager(repo)
    async with BlackboardDB(repo / ".harness" / "blackboard.db") as db:
        await db.create_task(CreateTaskRequest(title="abort", prompt="p"))
        claimed = await db.claim_next_task("agent-1")
        assert claimed is not None
        orig_update = db.update_task

        async def _cancel_on_wt_persist(
            tid: str, patch: TaskPatch, expected_status: TaskStatus | None = None
        ) -> object:
            if patch.worktree_id is not None:
                raise asyncio.CancelledError
            return await orig_update(tid, patch, expected_status=expected_status)

        async def _noop_slot(_slot: AgentSlotState) -> None:
            return None

        ctx = TaskExecContext(
            db=db,
            worktrees=worktrees,
            events=events,
            hub=hub,
            policy=policy,
            api_port=18420,
            register_runner=lambda _a, _r, _e: None,
            update_slot=_noop_slot,
        )
        monkeypatch.setattr(db, "update_task", _cancel_on_wt_persist)
        with pytest.raises(asyncio.CancelledError):
            await execute_claimed_task(
                ctx,
                "agent-1",
                claimed,
                OrchestratorConfig(preset_id=CliPresetId.CUSTOM, custom_cmd="echo ok"),
            )
        monkeypatch.undo()
        wt_dir = repo / ".harness" / "worktrees" / claimed.task_id
        assert not await asyncio.to_thread(wt_dir.exists)
        re_wt = await worktrees.create_worktree(claimed.task_id)
        assert re_wt.worktree_id == claimed.task_id


async def test_s06_kill_agent_holds_slot_and_stale_unbind_ignored(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    repo = tmp_path / "repo"
    await _init_repo(repo)
    events = EventBus()
    hub = TerminalHub(PolicyProxy(events))
    r_old, r_new = PtyRunner(), PtyRunner()
    resized: list[tuple[int, int]] = []

    async def _track_resize(cols: int, rows: int) -> None:
        resized.append((cols, rows))

    monkeypatch.setattr(r_new, "resize", _track_resize)
    hub.bind_session(SessionBinding(agent_id="agent-1", workspace_root=repo), r_old)
    hub.bind_session(SessionBinding(agent_id="agent-1", workspace_root=repo), r_new)
    hub.bind_session(SessionBinding(agent_id="agent-1", workspace_root=repo), None, r_old)
    await hub.resize("agent-1", 100, 30)
    assert resized == [(100, 30)]

    rt = WorkspaceRuntime(repo)
    await rt.startup()
    try:
        await rt.orchestrator.start_manual_agent(
            "agent-1", StartAgentRequest(preset_id=CliPresetId.SHELL, use_worktree=False)
        )
        stopping, release = asyncio.Event(), asyncio.Event()
        orig_clear = rt.policy.clear_scope

        async def _slow_kill_scope(task_id: str | None = None, agent_id: str | None = None) -> None:
            if agent_id == "agent-1":
                stopping.set()
                await release.wait()
            await orig_clear(task_id=task_id, agent_id=agent_id)

        monkeypatch.setattr(rt.policy, "clear_scope", _slow_kill_scope)
        kill_task = asyncio.create_task(rt.orchestrator.kill_agent("agent-1"))
        await asyncio.wait_for(stopping.wait(), timeout=5)
        with pytest.raises(HarnessError) as exc_info:
            await rt.orchestrator.start_manual_agent(
                "agent-1", StartAgentRequest(preset_id=CliPresetId.SHELL, use_worktree=False)
            )
        assert exc_info.value.code == ErrorCode.CONFLICT
        release.set()
        await kill_task
    finally:
        await rt.shutdown()


async def test_s11_and_recent_persistence(tmp_path: Path) -> None:
    denied = PtyRunResult(main_exit_code=0, verify_exit_code=126, verify_denied=True)
    assert needs_autofix(denied, 1, True) is False

    runner = PtyRunner()

    async def _noop(_c: str) -> None:
        return None

    async def _deny() -> bool:
        return False

    res = await runner.run(
        PtyRunSpec(
            argv=(sys.executable, "-c", "print('ok')"),
            cwd=tmp_path,
            env={},
            verify_cmd="echo check",
        ),
        _noop,
        on_verifying=_deny,
    )
    assert res.verify_denied is True

    store = tmp_path / "recent.json"
    repo_a, repo_b = tmp_path / "ra", tmp_path / "rb"
    await _init_repo(repo_a)
    await _init_repo(repo_b)
    rt1 = WorkspaceRuntime(repo_a, recent_store_path=store)
    await rt1.startup()
    await rt1.switch_workspace(repo_b)
    await rt1.shutdown()

    rt2 = WorkspaceRuntime(repo_a, recent_store_path=store)
    info = await rt2.startup()
    await rt2.shutdown()
    res_a = str(await asyncio.to_thread(repo_a.resolve))
    res_b = str(await asyncio.to_thread(repo_b.resolve))
    assert res_a in info.recent_workspaces
    assert res_b in info.recent_workspaces
