"""Phase A 复审加固定向回归：关仓取消恢复、关闭态 PolicyProxy 拦截与启动失败回滚。"""

from __future__ import annotations

import asyncio
from pathlib import Path

import pytest
from tests.worktree_fixtures import init_repo

from core.open_workspaces_store import (
    OpenWorkspacesState,
    compute_workspace_id,
    open_store_path_for,
    save_open_workspaces,
)
from core.policy import PolicySubject
from core.workspace_lock import WorkspaceLock
from core.workspace_registry import WorkspaceRegistry, get_session_or_404
from models.errors import ErrorCode, HarnessError


async def test_close_cancel_restores_drain_gate_and_closed_policy_rejects_eval(
    tmp_path: Path,
) -> None:
    repo_a, repo_b = tmp_path / "cancel_a", tmp_path / "cancel_b"
    await init_repo(repo_a)
    await init_repo(repo_b)
    reg = WorkspaceRegistry(repo_a)
    await reg.startup()
    try:
        await reg.open_workspace(repo_b)
        ws_a, ws_b = compute_workspace_id(repo_a), compute_workspace_id(repo_b)
        sess_a = get_session_or_404(reg, ws_a)
        sess_b = get_session_or_404(reg, ws_b)

        async with sess_a.drain_gate.track():
            close_task = asyncio.create_task(reg.close_workspace(ws_a))
            for _ in range(50):
                if sess_a.drain_gate.is_draining:
                    break
                await asyncio.sleep(0.01)
            assert sess_a.drain_gate.is_draining
            close_task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await close_task

        assert not sess_a.drain_gate.is_draining
        async with sess_a.drain_gate.track():
            pass
        assert get_session_or_404(reg, ws_a) is sess_a

        await reg.close_workspace(ws_b)
        assert sess_b.policy.is_closed
        with pytest.raises(HarnessError) as pol_exc:
            await sess_b.policy.evaluate(
                PolicySubject(agent_id="agent-1", workspace_root=repo_b),
                "git push origin main",
                repo_b,
            )
        assert pol_exc.value.code == ErrorCode.CONFLICT
    finally:
        await reg.shutdown()


async def test_registry_startup_cleans_up_restored_sessions_on_initial_failure(
    tmp_path: Path,
) -> None:
    repo_saved, repo_initial = tmp_path / "rb_saved", tmp_path / "rb_initial"
    await asyncio.to_thread(repo_saved.mkdir)
    await asyncio.to_thread(repo_initial.mkdir)
    store = tmp_path / "state" / "recent.json"
    await save_open_workspaces(
        open_store_path_for(store), OpenWorkspacesState(open_roots=(str(repo_saved),))
    )

    async with WorkspaceLock(repo_initial, 19999):
        reg = WorkspaceRegistry(repo_initial, recent_store_path=store)
        with pytest.raises(HarnessError) as exc_info:
            await reg.startup()
        assert exc_info.value.code == ErrorCode.CONFLICT
        assert reg.sessions == ()

    async with WorkspaceLock(repo_saved, 19998):
        pass
