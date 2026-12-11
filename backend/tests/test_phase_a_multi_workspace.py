"""Phase A 多仓库并发常驻架构集成测试：双仓隔离、修订号单调、卸载保护、持久化上限与 WS 隔离。"""

from __future__ import annotations

import asyncio
import json
import sys
from pathlib import Path
from types import MappingProxyType

import pytest
from httpx import ASGITransport, AsyncClient, Client
from main import create_app
from starlette.testclient import TestClient, WebSocketTestSession
from starlette.websockets import WebSocketDisconnect
from tests.worktree_fixtures import init_repo

from core.open_workspaces_store import MAX_OPEN_WORKSPACES, compute_workspace_id
from core.presets import PromptOptions, build_launch_spec
from models.schemas import CliPresetId

UI = MappingProxyType({"X-Harness-Client": "desktop-ui"})
HOOK = MappingProxyType({"X-Harness-Client": "cli-hook"})
ORIGIN = "http://localhost:5173"


def _read_until_token(ws: WebSocketTestSession, token: str) -> str:
    buf = ""
    for _ in range(30):
        buf += ws.receive_text()
        if token in buf:
            break
    return buf


async def test_concurrent_repos_isolation_revision_and_close_guards(tmp_path: Path) -> None:
    repo_a, repo_b = tmp_path / "repo_a", tmp_path / "repo_b"
    await init_repo(repo_a)
    await init_repo(repo_b)
    app = create_app(repo_a, recent_store_path=tmp_path / "recent.json")
    py = sys.executable.replace("\\", "/")

    async with (
        app.router.lifespan_context(app),
        AsyncClient(transport=ASGITransport(app=app), base_url="http://127.0.0.1") as c,
    ):
        snap0 = (await c.get("/api/workspaces", headers=UI)).json()
        ws_a, rev0 = snap0["active_workspace_id"], snap0["revision"]
        assert ws_a == compute_workspace_id(repo_a) and rev0 >= 1

        task_a = (
            await c.post(
                f"/api/workspaces/{ws_a}/tasks", headers=UI, json={"title": "A", "prompt": "p"}
            )
        ).json()
        cmd_a = f'"{py}" -c "import time; print(\'ALIVE_A\', flush=True); time.sleep(6)"'
        res_a = await c.post(
            f"/api/workspaces/{ws_a}/agents/agent-1/start",
            headers=UI,
            json={"preset_id": "custom", "custom_cmd": cmd_a, "use_worktree": False},
        )
        assert res_a.status_code == 200

        open_b = (
            await c.post("/api/workspaces", headers=UI, json={"repo_root": str(repo_b)})
        ).json()
        ws_b, rev1 = open_b["active_workspace_id"], open_b["revision"]
        assert ws_b == compute_workspace_id(repo_b) and rev1 > rev0
        assert len(open_b["workspaces"]) == 2

        foc_a = (await c.post(f"/api/workspaces/{ws_a}/focus", headers=UI)).json()
        foc_b = (await c.post(f"/api/workspaces/{ws_b}/focus", headers=UI)).json()
        assert foc_a["active_workspace_id"] == ws_a and foc_b["active_workspace_id"] == ws_b
        assert foc_b["revision"] > foc_a["revision"] > rev1

        task_b = (
            await c.post(
                f"/api/workspaces/{ws_b}/tasks", headers=UI, json={"title": "B", "prompt": "p"}
            )
        ).json()
        ta = (await c.get(f"/api/workspaces/{ws_a}/tasks", headers=UI)).json()
        tb = (await c.get(f"/api/workspaces/{ws_b}/tasks", headers=UI)).json()
        assert {t["task_id"] for t in ta} == {task_a["task_id"]}
        assert {t["task_id"] for t in tb} == {task_b["task_id"]}

        assert (await c.delete(f"/api/workspaces/{ws_a}", headers=UI)).status_code == 409
        close_b = await c.delete(f"/api/workspaces/{ws_b}", headers=UI)
        assert close_b.status_code == 200 and close_b.json()["active_workspace_id"] == ws_a
        assert (await c.get("/api/workspaces", headers=UI)).json()["revision"] > foc_b["revision"]

        agents_a = (await c.get(f"/api/workspaces/{ws_a}/agents", headers=UI)).json()["agents"]
        assert next(s for s in agents_a if s["agent_id"] == "agent-1")["status"] == "RUNNING"
        await c.post(f"/api/workspaces/{ws_a}/agents/agent-1/kill", headers=UI)
        health = (await c.get("/api/health")).json()
        assert health["workspaces_count"] == 1 and health["total_active_agents"] == 0


async def test_open_workspaces_persistence_restore_and_max_limit(tmp_path: Path) -> None:
    store = tmp_path / "state" / "recent_workspaces.json"
    repos = [tmp_path / f"repo_{i}" for i in range(MAX_OPEN_WORKSPACES + 1)]
    for repo in repos:
        await asyncio.to_thread(repo.mkdir, parents=True)

    app1 = create_app(repos[0], recent_store_path=store)
    async with (
        app1.router.lifespan_context(app1),
        AsyncClient(transport=ASGITransport(app=app1), base_url="http://127.0.0.1") as c,
    ):
        missing = await c.post(
            "/api/workspaces", headers=UI, json={"repo_root": str(tmp_path / "no")}
        )
        assert missing.status_code == 404
        for idx in range(1, MAX_OPEN_WORKSPACES):
            res = await c.post("/api/workspaces", headers=UI, json={"repo_root": str(repos[idx])})
            assert res.status_code == 200
        overflow = await c.post("/api/workspaces", headers=UI, json={"repo_root": str(repos[-1])})
        assert overflow.status_code == 409
        idem = await c.post("/api/workspaces", headers=UI, json={"repo_root": str(repos[1])})
        assert idem.status_code == 200
        assert idem.json()["active_workspace_id"] == compute_workspace_id(repos[1])

    assert await asyncio.to_thread(store.with_name("open_workspaces.json").is_file)
    app2 = create_app(repos[0], recent_store_path=store)
    async with (
        app2.router.lifespan_context(app2),
        AsyncClient(transport=ASGITransport(app=app2), base_url="http://127.0.0.1") as c,
    ):
        restored = (await c.get("/api/workspaces", headers=UI)).json()
        assert len(restored["workspaces"]) == MAX_OPEN_WORKSPACES
        assert restored["active_workspace_id"] == compute_workspace_id(repos[0])


def test_ws_events_terminal_isolation_and_close_disconnect(tmp_path: Path) -> None:
    repo_a, repo_b = tmp_path / "ws_a", tmp_path / "ws_b"
    asyncio.run(init_repo(repo_a))
    asyncio.run(init_repo(repo_b))
    app = create_app(repo_a, allow_dev_origin=True)
    ws_a, ws_b = compute_workspace_id(repo_a), compute_workspace_id(repo_b)
    py, ui = sys.executable.replace("\\", "/"), dict(UI)

    with TestClient(app) as tc:
        with (
            pytest.raises(WebSocketDisconnect) as bad_exc,
            tc.websocket_connect(
                "/ws/terminal/ws-unknown00000/agent-1", headers={"origin": ORIGIN}
            ),
        ):
            pass
        assert bad_exc.value.code == 1008

        with tc.websocket_connect("/ws/events", headers={"origin": ORIGIN}) as ev_ws:
            Client.post(tc, "/api/workspaces", headers=ui, json={"repo_root": str(repo_b)})
            ev1 = json.loads(ev_ws.receive_text())
            assert ev1["type"] == "workspaces_changed"
            assert ev1["payload"]["active_workspace_id"] == ws_b
            Client.post(
                tc, f"/api/workspaces/{ws_a}/tasks", headers=ui, json={"title": "A", "prompt": "p"}
            )
            ev2 = json.loads(ev_ws.receive_text())
            assert ev2["type"] == "task_updated" and ev2["workspace_id"] == ws_a

        for ws_id, tag in ((ws_a, "TOKEN_ALPHA"), (ws_b, "TOKEN_BETA")):
            cmd = f'"{py}" -c "import time; print(\'{tag}\', flush=True); time.sleep(3)"'
            Client.post(
                tc,
                f"/api/workspaces/{ws_id}/agents/agent-1/start",
                headers=ui,
                json={"preset_id": "custom", "custom_cmd": cmd, "use_worktree": False},
            )
        with tc.websocket_connect(f"/ws/terminal/{ws_a}/agent-1", headers={"origin": ORIGIN}) as ta:
            buf_a = _read_until_token(ta, "TOKEN_ALPHA")
            assert "TOKEN_ALPHA" in buf_a and "TOKEN_BETA" not in buf_a
        with tc.websocket_connect(f"/ws/terminal/{ws_b}/agent-1", headers={"origin": ORIGIN}) as tb:
            buf_b = _read_until_token(tb, "TOKEN_BETA")
            assert "TOKEN_BETA" in buf_b and "TOKEN_ALPHA" not in buf_b
            Client.post(tc, f"/api/workspaces/{ws_b}/agents/agent-1/kill", headers=ui)
            assert Client.delete(tc, f"/api/workspaces/{ws_b}", headers=ui).status_code == 200
            with pytest.raises(WebSocketDisconnect) as closed_exc:
                # Closing cannot retract terminal frames already delivered to the client.
                for _ in range(256):
                    buf_b += tb.receive_text()
                    assert "TOKEN_ALPHA" not in buf_b
            assert closed_exc.value.code == 1000
        Client.post(tc, f"/api/workspaces/{ws_a}/agents/agent-1/kill", headers=ui)


async def test_policy_check_workspace_routing_and_launch_env(tmp_path: Path) -> None:
    repo_a, repo_b = tmp_path / "pol_a", tmp_path / "pol_b"
    await init_repo(repo_a)
    await init_repo(repo_b)
    ws_a, ws_b = compute_workspace_id(repo_a), compute_workspace_id(repo_b)

    spec = build_launch_spec(
        CliPresetId.CUSTOM, "agent-1", PromptOptions(custom_cmd="echo hi", workspace_id=ws_a)
    )
    assert spec.env.get("HARNESS_WORKSPACE_ID") == ws_a

    app = create_app(repo_a)
    async with (
        app.router.lifespan_context(app),
        AsyncClient(transport=ASGITransport(app=app), base_url="http://127.0.0.1") as c,
    ):
        await c.post("/api/workspaces", headers=UI, json={"repo_root": str(repo_b)})
        req_a = {
            "workspace_id": ws_a,
            "agent_id": "agent-1",
            "command": "git push origin main",
            "cwd": str(repo_a),
        }
        chk_a = asyncio.create_task(c.post("/api/policy/check", headers=HOOK, json=req_a))
        pend_a: list[dict[str, object]] = []
        for _ in range(100):
            pend_a = (await c.get(f"/api/workspaces/{ws_a}/approvals", headers=UI)).json()
            if pend_a:
                break
            await asyncio.sleep(0.02)
        pend_b = (await c.get(f"/api/workspaces/{ws_b}/approvals", headers=UI)).json()
        assert len(pend_a) == 1 and pend_b == []
        await c.post(
            f"/api/workspaces/{ws_a}/approvals/{pend_a[0]['request_id']}",
            headers=UI,
            json={"approved": True},
        )
        assert (await chk_a).json()["allowed"] is True

        req_fb = {"agent_id": "agent-1", "command": "pytest -q", "cwd": str(repo_b)}
        chk_fb = await c.post("/api/policy/check", headers=HOOK, json=req_fb)
        assert chk_fb.status_code == 200 and chk_fb.json()["allowed"] is True

        req_bad = {
            "workspace_id": "ws-000000000000",
            "agent_id": "agent-1",
            "command": "pytest -q",
            "cwd": str(repo_b),
        }
        assert (await c.post("/api/policy/check", headers=HOOK, json=req_bad)).status_code == 403
