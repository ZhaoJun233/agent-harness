"""复审 cf6189b 安全、分支所有权、核心合并统一与 Origin 白名单回归测试（S08, S03, S09, N02）。"""

from __future__ import annotations

import asyncio
from pathlib import Path

import main as backend_main
import pytest
from httpx import ASGITransport, AsyncClient, Client
from starlette.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from core.git_ops import resolve_dependency_base, run_git
from core.runtime import WorkspaceRuntime
from core.workspace_registry import WorkspaceRegistry, get_session_or_404
from db.blackboard import BlackboardDB
from models.errors import ErrorCode, HarnessError
from models.requests import CreateTaskRequest, TaskPatch
from models.schemas import TaskStatus


async def _init_repo(repo: Path) -> None:
    await asyncio.to_thread(repo.mkdir, parents=True, exist_ok=True)
    await run_git(repo, ("init", "-b", "main"))
    await run_git(repo, ("config", "user.name", "Test"))
    await run_git(repo, ("config", "user.email", "t@local"))
    await asyncio.to_thread((repo / "README.md").write_text, "base\n", "utf-8")
    await run_git(repo, ("add", "README.md"))
    await run_git(repo, ("commit", "-m", "init"))


def _write_file_sync(path: Path, content: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content, encoding="utf-8")


async def test_s08_committed_private_env_rejected_on_merge_and_parent_relay(tmp_path: Path) -> None:
    repo = tmp_path / "repo"
    await _init_repo(repo)
    rt = WorkspaceRuntime(repo)
    await rt.startup()
    try:
        wt = await rt.worktree.create_worktree("leak-1")
        wt_path = Path(wt.worktree_path)
        await asyncio.to_thread(_write_file_sync, wt_path / "sub" / ".env.local", "SECRET=1\n")
        await asyncio.to_thread(_write_file_sync, wt_path / ".env.example", "EXAMPLE=1\n")
        await run_git(wt_path, ("add", "sub/.env.local", ".env.example"))
        await run_git(wt_path, ("commit", "-m", "commit secret"))

        with pytest.raises(HarnessError) as exc_info:
            await rt.worktree.merge_worktree("leak-1")
        assert exc_info.value.code == ErrorCode.CONFLICT
        assert await asyncio.to_thread((wt_path / "sub" / ".env.local").is_file)
        assert not await asyncio.to_thread((repo / "sub" / ".env.local").exists)

        with pytest.raises(HarnessError) as relay_exc:
            await resolve_dependency_base(repo, ("leak-1",))
        assert relay_exc.value.code == ErrorCode.FORBIDDEN
    finally:
        await rt.shutdown()


async def test_s03_preexisting_non_harness_branch_not_overwritten(tmp_path: Path) -> None:
    repo = tmp_path / "repo"
    await _init_repo(repo)
    await run_git(repo, ("checkout", "-b", "harness/agent-1"))
    await asyncio.to_thread(_write_file_sync, repo / "user_work.txt", "important\n")
    await run_git(repo, ("add", "user_work.txt"))
    await run_git(repo, ("commit", "-m", "user commit"))
    _, expected_sha, _ = await run_git(repo, ("rev-parse", "refs/heads/harness/agent-1"))
    await run_git(repo, ("checkout", "main"))

    rt = WorkspaceRuntime(repo)
    await rt.startup()
    try:
        with pytest.raises(HarnessError) as exc_info:
            await rt.worktree.create_worktree("agent-1")
        assert exc_info.value.code == ErrorCode.CONFLICT
        _, actual_sha, _ = await run_git(repo, ("rev-parse", "refs/heads/harness/agent-1"))
        assert actual_sha.strip() == expected_sha.strip()

        await rt.worktree.remove_worktree("agent-1")
        _, after_rm_sha, _ = await run_git(repo, ("rev-parse", "refs/heads/harness/agent-1"))
        assert after_rm_sha.strip() == expected_sha.strip()
    finally:
        await rt.shutdown()


def test_s09_origin_allowlist_rejects_arbitrary_loopback_ports(tmp_path: Path) -> None:
    prod_app = backend_main.create_app(tmp_path)
    with TestClient(prod_app) as prod_client:
        prod_5173 = Client.options(
            prod_client,
            "/api/workspaces",
            headers={
                "Origin": "http://localhost:5173",
                "Access-Control-Request-Method": "GET",
                "Access-Control-Request-Headers": "X-Harness-Client",
            },
        )
        assert prod_5173.headers.get("access-control-allow-origin") is None
    app = backend_main.create_app(tmp_path, allow_dev_origin=True)
    with TestClient(app) as client:
        for allowed in ("http://127.0.0.1:5173", "http://localhost:5173", "tauri://localhost"):
            res = Client.options(
                client,
                "/api/workspaces",
                headers={
                    "Origin": allowed,
                    "Access-Control-Request-Method": "GET",
                    "Access-Control-Request-Headers": "X-Harness-Client",
                },
            )
            assert res.status_code == 200
            assert res.headers.get("access-control-allow-origin") == allowed
        for blocked in ("http://127.0.0.1:9999", "http://localhost:3000", "null"):
            res = Client.options(
                client,
                "/api/workspaces",
                headers={
                    "Origin": blocked,
                    "Access-Control-Request-Method": "GET",
                    "Access-Control-Request-Headers": "X-Harness-Client",
                },
            )
            assert res.headers.get("access-control-allow-origin") is None
            with (
                pytest.raises(WebSocketDisconnect),
                client.websocket_connect("/ws/events", headers={"origin": blocked}),
            ):
                pass


async def test_n02_core_merge_and_http_merge_both_reject_active_worktree(tmp_path: Path) -> None:
    repo = tmp_path / "repo"
    await _init_repo(repo)
    app = backend_main.create_app(repo)
    async with (
        app.router.lifespan_context(app),
        AsyncClient(transport=ASGITransport(app=app), base_url="http://127.0.0.1") as client,
    ):
        reg: WorkspaceRegistry = app.state.registry
        ws = reg.active_workspace_id
        assert ws is not None
        sess = get_session_or_404(reg, ws)
        task = await sess.board.create_task(CreateTaskRequest(title="busy", prompt="do work"))
        wt = await sess.worktree.create_worktree(task.task_id)
        async with BlackboardDB(repo / ".harness" / "blackboard.db") as db:
            await db.update_task(
                task.task_id, TaskPatch(status=TaskStatus.RUNNING, worktree_id=wt.worktree_id)
            )
        with pytest.raises(HarnessError) as core_exc:
            await sess.worktree.merge_worktree(task.task_id)
        assert core_exc.value.code == ErrorCode.CONFLICT

        http_res = await client.post(
            f"/api/workspaces/{ws}/worktrees/{task.task_id}/merge",
            headers={"X-Harness-Client": "desktop-ui"},
        )
        assert http_res.status_code == 409
