from __future__ import annotations

import asyncio
import json
import sys
from pathlib import Path

from httpx import ASGITransport, AsyncClient, Client
from main import create_app
from starlette.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from core.git_ops import git_commit_args, run_git
from core.policy import PolicySubject
from core.runtime import WorkspaceRuntime

DESKTOP_HEADERS = (("X-Harness-Client", "desktop-ui"),)
HOOK_HEADERS = (("X-Harness-Client", "cli-hook"),)
LOCAL_ORIGIN = "http://localhost:5173"


def _seed_repo_sync(repo: Path) -> None:
    repo.mkdir(parents=True, exist_ok=True)
    (repo / "app.txt").write_text("base\n", encoding="utf-8")


async def _init_git_repo(repo: Path) -> None:
    await asyncio.to_thread(_seed_repo_sync, repo)
    await run_git(repo, ("init", "-b", "main"))
    await run_git(repo, ("config", "user.name", "Test"))
    await run_git(repo, ("config", "user.email", "t@local"))
    await run_git(repo, ("add", "-A"))
    identity = await git_commit_args(repo)
    await run_git(repo, (*identity, "commit", "-m", "seed"))


async def test_rest_security_health_and_workspace_conflict(tmp_path: Path) -> None:
    repo_a = tmp_path / "repo_a"
    repo_b = tmp_path / "repo_b"
    await _init_git_repo(repo_a)
    await _init_git_repo(repo_b)
    app = create_app(repo_a)
    headers = dict(DESKTOP_HEADERS)

    async with (
        app.router.lifespan_context(app),
        AsyncClient(transport=ASGITransport(app=app), base_url="http://127.0.0.1") as client,
    ):
        health = await client.get("/api/health")
        assert health.status_code == 200
        assert health.json()["app"] == "agent-harness"

        assert (await client.get("/api/tasks")).status_code == 403
        assert (
            await client.get("/api/tasks", headers={"X-Harness-Client": "bad"})
        ).status_code == 403

        created = await client.post(
            "/api/tasks",
            headers=headers,
            json={"title": "API task", "prompt": "do work"},
        )
        assert created.status_code == 200
        task_id = created.json()["task_id"]

        presets = await client.get("/api/presets", headers=headers)
        assert presets.status_code == 200
        assert len(presets.json()) >= 5

        py = sys.executable.replace("\\", "/")
        start_res = await client.post(
            "/api/agents/agent-1/start",
            headers=headers,
            json={
                "preset_id": "custom",
                "custom_cmd": f'"{py}" -c "import time; time.sleep(5)"',
                "use_worktree": False,
            },
        )
        assert start_res.status_code == 200

        switch_conflict = await client.post(
            "/api/workspace", headers=headers, json={"repo_root": str(repo_b)}
        )
        assert switch_conflict.status_code == 409

        await client.post("/api/agents/agent-1/kill", headers=headers)
        switch_ok = await client.post(
            "/api/workspace", headers=headers, json={"repo_root": str(repo_b)}
        )
        assert switch_ok.status_code == 200
        assert Path(switch_ok.json()["repo_root"]) == repo_b.resolve()
        listed = (await client.get("/api/tasks", headers=headers)).json()
        assert task_id not in {t["task_id"] for t in listed}


async def test_policy_check_approval_and_disconnect_revoke(tmp_path: Path) -> None:
    repo = tmp_path / "repo"
    await _init_git_repo(repo)
    app = create_app(repo)
    ui_headers = dict(DESKTOP_HEADERS)
    hook_headers = dict(HOOK_HEADERS)

    async with (
        app.router.lifespan_context(app),
        AsyncClient(transport=ASGITransport(app=app), base_url="http://127.0.0.1") as client,
    ):
        safe_res = await client.post(
            "/api/policy/check",
            headers=hook_headers,
            json={
                "agent_id": "agent-1",
                "task_id": "",
                "command": "pytest -q",
                "cwd": str(repo),
            },
        )
        assert safe_res.status_code == 200
        assert safe_res.json()["allowed"] is True

        check_task = asyncio.create_task(
            client.post(
                "/api/policy/check",
                headers=hook_headers,
                json={
                    "agent_id": "agent-1",
                    "task_id": "t1",
                    "command": "git push origin HEAD",
                    "cwd": str(repo),
                },
            )
        )
        await asyncio.sleep(0.05)
        pending = (await client.get("/api/approvals", headers=ui_headers)).json()
        assert len(pending) == 1
        req_id = pending[0]["request_id"]
        await client.post(
            f"/api/approvals/{req_id}",
            headers=ui_headers,
            json={"approved": True, "allow_task_similar": False},
        )
        final_res = await check_task
        assert final_res.json()["allowed"] is True

        runtime: WorkspaceRuntime = app.state.runtime
        _, pending_req = await runtime.policy.evaluate(
            PolicySubject(agent_id="agent-2", task_id=None, workspace_root=repo),
            "git push origin main",
            repo,
        )
        assert pending_req is not None
        await runtime.policy.clear_scope(agent_id="agent-2")
        assert (await client.get("/api/approvals", headers=ui_headers)).json() == []


def test_websocket_origin_guard_and_terminal_stream(tmp_path: Path) -> None:
    repo = tmp_path / "repo"
    asyncio.run(_init_git_repo(repo))
    app = create_app(repo, allow_dev_origin=True)
    headers = dict(DESKTOP_HEADERS)
    ws_test_client = TestClient(app)

    with ws_test_client:
        try:
            with ws_test_client.websocket_connect("/ws/events", headers={"origin": "null"}):
                raise AssertionError("null origin should be rejected")
        except WebSocketDisconnect:
            pass

        with ws_test_client.websocket_connect(
            "/ws/events", headers={"origin": LOCAL_ORIGIN}
        ) as ev_ws:
            created = Client.post(
                ws_test_client,
                "/api/tasks",
                headers=headers,
                json={"title": "WS Event Task", "prompt": "check ws"},
            )
            assert created.status_code == 200
            msg = json.loads(ev_ws.receive_text())
            assert msg["type"] == "task_updated"

        py = sys.executable.replace("\\", "/")
        ping_code = (
            "import sys; print('PING', flush=True); print(sys.stdin.readline().strip(), flush=True)"
        )
        start_res = Client.post(
            ws_test_client,
            "/api/agents/agent-1/start",
            headers=headers,
            json={
                "preset_id": "custom",
                "custom_cmd": f'"{py}" -c "{ping_code}"',
                "use_worktree": False,
            },
        )
        assert start_res.status_code == 200
        with ws_test_client.websocket_connect(
            "/ws/terminal/agent-1", headers={"origin": LOCAL_ORIGIN}
        ) as term_ws:
            collected = ""
            for _ in range(30):
                collected += term_ws.receive_text()
                if "PING" in collected:
                    break
            assert "PING" in collected
            term_ws.send_text(json.dumps({"type": "resize", "cols": 100, "rows": 30}))
            term_ws.send_text(json.dumps({"type": "input", "data": "PONG\r"}))
            for _ in range(30):
                collected += term_ws.receive_text()
                if "PONG" in collected:
                    break
            assert "PONG" in collected
        Client.post(ws_test_client, "/api/agents/agent-1/kill", headers=headers)
