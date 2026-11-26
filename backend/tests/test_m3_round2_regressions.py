"""M3 第二轮加固回归测试。"""

from __future__ import annotations

import asyncio
from pathlib import Path

from core.board import TaskBoardService
from core.events import EventBus
from core.git_ops import run_git
from core.policy import PolicyProxy
from core.pty_runner import PtyRunner
from core.terminal_hub import SessionBinding, TerminalHub
from core.worktree import WorktreeManager
from core.worktree_diff import collect_worktree_diff
from db.blackboard import BlackboardDB
from models.requests import CreateTaskRequest, RetryTaskRequest, TaskPatch
from models.schemas import TaskStatus


def _write_doc(path: Path, text: str) -> None:
    path.write_text(text, encoding="utf-8")


async def test_collect_worktree_diff_decodes_c_quoted_utf8_filename(tmp_path: Path) -> None:
    await run_git(tmp_path, ("init", "-b", "main"))
    await run_git(tmp_path, ("config", "user.name", "Tester"))
    await run_git(tmp_path, ("config", "user.email", "tester@example.com"))
    await run_git(tmp_path, ("config", "core.quotepath", "true"))
    target = tmp_path / "文档.md"
    await asyncio.to_thread(_write_doc, target, "line1\n")
    await run_git(tmp_path, ("add", "文档.md"))
    await run_git(tmp_path, ("commit", "-m", "init"))
    _, base_sha, _ = await run_git(tmp_path, ("rev-parse", "HEAD"))
    await asyncio.to_thread(_write_doc, target, "line1\nline2\n")

    diff_text, stats = await collect_worktree_diff(tmp_path, base_sha.strip(), frozenset())
    assert "文档.md" in diff_text or "\\346\\226\\207" in diff_text
    assert len(stats) == 1
    assert stats[0].path == "文档.md"
    assert stats[0].additions == 1


async def test_retry_task_clears_verify_cmd_when_explicitly_set_none(tmp_path: Path) -> None:
    async with BlackboardDB(tmp_path / "harness.db") as db:
        board = TaskBoardService(db, WorktreeManager(tmp_path), EventBus())
        task = await board.create_task(
            CreateTaskRequest(title="T1", prompt="do work", verify_cmd="pytest")
        )
        await db.update_task(task.task_id, TaskPatch(status=TaskStatus.FAILED))

        kept = await board.retry_task(task.task_id, RetryTaskRequest(prompt="retry keep"))
        assert kept.verify_cmd == "pytest"

        await db.update_task(kept.task_id, TaskPatch(status=TaskStatus.FAILED))
        cleared = await board.retry_task(
            task.task_id, RetryTaskRequest(prompt="retry clear", verify_cmd=None)
        )
        assert cleared.verify_cmd is None


async def test_terminal_hub_caches_resize_before_runner_binds(tmp_path: Path) -> None:
    hub = TerminalHub(PolicyProxy(EventBus()))
    await hub.resize("agent-1", 88, 30)
    runner = PtyRunner()
    dims = hub.bind_session(SessionBinding(agent_id="agent-1", workspace_root=tmp_path), runner)
    assert dims == (30, 88)
    unbound = hub.bind_session(SessionBinding(agent_id="agent-1", workspace_root=tmp_path), None)
    assert unbound is None
