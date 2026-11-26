"""总 Review 闭环并发、Worktree 软链保护、PTY 强杀与运行时状态机回归测试。"""

from __future__ import annotations

import asyncio
import os
from pathlib import Path

import pytest

from core.board import TaskBoardService
from core.events import EventBus
from core.git_ops import run_git
from core.orchestrator import Orchestrator, OrchestratorDeps
from core.policy import PolicyProxy, PolicySubject
from core.pty_runner import PtyRunner, PtyRunSpec
from core.runtime import WorkspaceRuntime
from core.slot_registry import SlotRegistry
from core.terminal_hub import TerminalHub
from core.worktree import WorktreeManager
from core.worktree_env import ungraft_worktree_env
from db.blackboard import BlackboardDB
from models.errors import ErrorCode, HarnessError
from models.requests import CreateTaskRequest, StartAgentRequest, TaskPatch
from models.schemas import CliPresetId, TaskStatus


async def _init_git_repo(tmp_path: Path) -> Path:
    repo = tmp_path / "repo"
    repo.mkdir()
    await run_git(repo, ("init", "-b", "main"))
    await run_git(repo, ("config", "user.email", "ci@example.com"))
    await run_git(repo, ("config", "user.name", "CI"))
    (repo / "README.md").write_text("hi\n", encoding="utf-8")
    await run_git(repo, ("add", "README.md"))
    await run_git(repo, ("commit", "-m", "init"))
    return repo


async def test_ungraft_merge_preserves_legitimate_root_symlinks(tmp_path: Path) -> None:
    wt = tmp_path / "wt"
    repo = tmp_path / "repo"
    wt.mkdir()
    repo.mkdir()
    target = wt / "README.md"
    target.write_text("hi", encoding="utf-8")
    legit_link = wt / "doc_link"
    try:
        os.symlink(target, legit_link)
    except OSError:
        pytest.skip("OS does not permit unprivileged symlink creation")

    await ungraft_worktree_env(repo, "wt-1", wt, remove_manifest=False)
    assert legit_link.is_symlink()

    await ungraft_worktree_env(repo, "wt-1", wt, remove_manifest=True)
    assert not await asyncio.to_thread(os.path.lexists, legit_link)


async def test_merge_worktree_preserves_committed_symlink(tmp_path: Path) -> None:
    repo = await _init_git_repo(tmp_path)
    link = repo / "readme_link"
    try:
        os.symlink("README.md", link)
    except OSError:
        pytest.skip("OS does not permit unprivileged symlink creation")
    await run_git(repo, ("add", "readme_link"))
    await run_git(repo, ("commit", "-m", "add symlink"))

    wt = WorktreeManager(repo)
    info = await wt.create_worktree("t-sym")
    (Path(info.worktree_path) / "feature.txt").write_text("ok", encoding="utf-8")
    res = await wt.merge_worktree("t-sym")
    assert res.merged
    assert (repo / "readme_link").is_symlink()
    assert (repo / "feature.txt").read_text(encoding="utf-8") == "ok"


async def test_pty_runner_pre_run_kill_does_not_spawn(tmp_path: Path) -> None:
    runner = PtyRunner()
    await runner.kill()

    async def _noop(_chunk: str) -> None:
        return None

    res = await runner.run(PtyRunSpec(argv=("echo", "hi"), cwd=tmp_path, env={}), _noop)
    assert res.killed is True
    assert res.main_exit_code == 1


async def test_clear_scope_and_expected_status_guard(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    events = EventBus()
    policy = PolicyProxy(events)
    _, req = await policy.evaluate(
        PolicySubject(agent_id="agent-1", workspace_root=tmp_path), "git push origin main", tmp_path
    )
    assert req is not None
    await policy.clear_scope(agent_id="agent-1")
    resolved = await policy.wait_for_approval(req.request_id)
    assert resolved.approved is False

    async with BlackboardDB(tmp_path / ".harness" / "blackboard.db") as db:
        task = await db.create_task(CreateTaskRequest(title="t", prompt="p"))
        await db.update_task(task.task_id, TaskPatch(status=TaskStatus.FAILED))
        with pytest.raises(HarnessError) as exc_info:
            await db.update_task(
                task.task_id,
                TaskPatch(status=TaskStatus.RUNNING),
                expected_status=TaskStatus.WAITING_APPROVAL,
            )
        assert exc_info.value.code == ErrorCode.CONFLICT

    rt = WorkspaceRuntime(tmp_path)
    await rt.startup()
    other = tmp_path / "other"
    other.mkdir()
    in_shutdown, release = asyncio.Event(), asyncio.Event()
    orig_shutdown = rt.shutdown

    async def _paused_shutdown() -> None:
        in_shutdown.set()
        await release.wait()
        await orig_shutdown()

    monkeypatch.setattr(rt, "shutdown", _paused_shutdown)
    try:
        switch_task = asyncio.create_task(rt.switch_workspace(other))
        await asyncio.wait_for(in_shutdown.wait(), timeout=5)
        with pytest.raises(HarnessError) as switch_exc:
            _ = rt.orchestrator
        assert switch_exc.value.code == ErrorCode.CONFLICT
        release.set()
        await switch_task
    finally:
        release.set()
        await rt.shutdown()


async def test_orchestrator_closed_blocks_manual_start_and_delete_emits_event(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    repo = await _init_git_repo(tmp_path)
    events = EventBus()
    published: list[str] = []

    async def _capture(raw: str) -> None:
        published.append(raw)

    events.subscribe(_capture)
    async with BlackboardDB(repo / ".harness" / "blackboard.db") as db:
        wt = WorktreeManager(repo)
        board = TaskBoardService(db, wt, events)
        task = await board.create_task(CreateTaskRequest(title="del", prompt="p"))
        await db.update_task(task.task_id, TaskPatch(worktree_id="wt-gone"))

        async def _boom(_wt_id: str) -> None:
            raise OSError("locked")

        monkeypatch.setattr(wt, "remove_worktree", _boom)
        with pytest.raises(OSError):
            await board.delete_task(task.task_id)
        assert len(await board.list_tasks()) == 1
        assert not any("task_deleted" in item for item in published)

        monkeypatch.undo()
        deleted = await board.delete_task(task.task_id)
        assert deleted.deleted is True
        assert await board.list_tasks() == []
        assert any("task_deleted" in item for item in published)

        policy = PolicyProxy(events)
        orch = Orchestrator(
            OrchestratorDeps(
                db=db,
                worktrees=wt,
                hub=TerminalHub(policy),
                policy=policy,
                events=events,
                slots=SlotRegistry(events, ("agent-1",)),
            )
        )
        await orch.stop_orchestrator(close=True)
        with pytest.raises(HarnessError) as exc:
            await orch.start_manual_agent(
                "agent-1", StartAgentRequest(preset_id=CliPresetId.SHELL, use_worktree=False)
            )
        assert exc.value.code == ErrorCode.CONFLICT
