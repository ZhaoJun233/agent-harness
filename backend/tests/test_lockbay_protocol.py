"""Drive identical HTTP and WebSocket exchanges through two real, isolated listeners."""

from __future__ import annotations

import asyncio
import json
import os
from pathlib import Path
from typing import cast

import httpx
from tests.lockbay_servers import daemon_binary, python_server, rust_server
from tests.test_architecture import REPO_ROOT
from tests.worktree_fixtures import init_repo
from websockets.asyncio.client import connect
from websockets.typing import Origin

from core.open_workspaces_store import compute_workspace_id
from models.preview import (
    ClosePreviewSessionResponse,
    CreateDesignNoteRequest,
    CreatePreviewSessionRequest,
    DesignBoundingRect,
    DesignNoteResponse,
    DesignSourceHint,
    DesignViewport,
    PreviewSessionInfo,
)
from models.requests import (
    OrchestratorStateResponse,
    PolicyCheckResponse,
    ResolveApprovalRequest,
    StartAgentRequest,
    StartOrchestratorRequest,
)
from models.workspaces import CloseWorkspaceResponse, HealthResponse, WorkspacesSnapshotResponse
from models.ws import TerminalInputFrame, TerminalResizeFrame


async def _scenario(origin: str, repo: Path, second: Path) -> list[object]:
    results: list[object] = []
    ui = {"x-harness-client": "desktop-ui"}
    ws_id, ws_b = compute_workspace_id(repo), compute_workspace_id(second)

    def record(resp: httpx.Response, code: int) -> object:
        assert resp.status_code == code, resp.text
        body = resp.json()
        results.append((code, body))
        return body

    async with httpx.AsyncClient(base_url=origin, trust_env=False) as client:
        parsed = HealthResponse.model_validate(record(await client.get("/api/health"), 200))
        assert parsed.active_workspace_id == ws_id and parsed.app == "agent-harness"
        assert parsed.active_workspace and parsed.active_workspace.metadata_version
        instance = parsed.active_workspace.metadata_version.instance
        WorkspacesSnapshotResponse.model_validate(
            record(await client.get("/api/workspaces", headers=ui), 200)
        )
        record(await client.get("/api/workspaces"), 403)
        record(await client.get(f"/api/workspaces/{ws_id}/agents", headers=ui), 200)
        for pid, code in (("abc", 400), ("1", 409), (str(os.getpid()), 200)):
            record(
                await client.get("/api/workspaces", headers={**ui, "x-harness-parent-pid": pid}),
                code,
            )
        for root, code in ((str(repo / "missing"), 404), ("", 400)):
            record(await client.post("/api/workspaces", headers=ui, json={"repo_root": root}), code)
        bad_bodies: tuple[object, ...] = ({}, {"repo_root": None}, list[str]())
        for bad in bad_bodies:
            record(await client.post("/api/workspaces", headers=ui, json=bad), 400)
        for invalid in ("bad.", "CoN"):
            record(await client.post(f"/api/workspaces/{invalid}/focus", headers=ui), 400)
        record(await client.post("/api/workspaces/ws-missing/focus", headers=ui), 404)
        record(await client.get("/not-a-route"), 404)
        ws_url = origin.replace("http:", "ws:") + "/ws/events"
        async with connect(ws_url, origin=Origin("http://localhost:5173"), proxy=None) as ws:
            for method, path, body in (
                ("POST", "/api/workspaces", {"repo_root": str(second)}),
                ("POST", f"/api/workspaces/{ws_id}/focus", None),
                ("DELETE", f"/api/workspaces/{ws_b}", None),
                ("DELETE", f"/api/workspaces/{ws_id}", None),
            ):
                payload = record(await client.request(method, path, json=body, headers=ui), 200)
                if method == "DELETE":
                    CloseWorkspaceResponse.model_validate(payload)
                event = json.loads(await asyncio.wait_for(ws.recv(), 5))
                assert event["type"] == "workspaces_changed"
                WorkspacesSnapshotResponse.model_validate(event["payload"])
                results.append(event)
                if method == "DELETE":
                    for ordinal in range(1, 5):
                        reset = json.loads(await asyncio.wait_for(ws.recv(), 5))
                        assert (
                            reset["type"] == "agent_status"
                            and reset["payload"]["agent_id"] == f"agent-{ordinal}"
                        )
                        results.append(reset)
        empty = HealthResponse.model_validate(record(await client.get("/api/health"), 200))
        assert empty.active_workspace is None and empty.workspaces_count == 0
    return [_normalize(item, instance) for item in results]


def _normalize(item: object, instance: str) -> object:
    # Compare the nonce's stability and shape independently; all other wire fields compare exactly.
    if isinstance(item, list | tuple):
        return [_normalize(v, instance) for v in cast(list[object], item)]
    if isinstance(item, dict):
        obj = cast(dict[str, object], item)
        if "instance" in obj:
            assert obj["instance"] == instance
        return {k: "<boot>" if k == "instance" else _normalize(v, instance) for k, v in obj.items()}
    return item


async def test_workspace_protocol_over_real_http_and_ws(tmp_path: Path) -> None:
    first, second = tmp_path / "repo", tmp_path / "second"
    await init_repo(first)
    await asyncio.to_thread(second.mkdir)
    async with python_server(first, tmp_path / "python") as origin:
        expected = await _scenario(origin, first, second)
    async with rust_server(await daemon_binary(), first, tmp_path / "rust") as origin:
        actual = await _scenario(origin, first, second)
    assert actual == expected


async def test_workspace_response_schema_matches_existing_zod_fields() -> None:
    proc = await asyncio.create_subprocess_exec(
        "node",
        "scripts/check_lockbay_schema.mjs",
        await daemon_binary(),
        cwd=REPO_ROOT,
    )
    assert await proc.wait() == 0


async def test_manual_dto_fields_match_python() -> None:
    proc = await asyncio.create_subprocess_exec(
        await daemon_binary(), "--print-schema", stdout=asyncio.subprocess.PIPE
    )
    out, _ = await asyncio.wait_for(proc.communicate(), 10)
    assert proc.returncode == 0
    schemas = json.loads(out)
    for key, model in (
        ("preview_session", PreviewSessionInfo),
        ("new_session", CreatePreviewSessionRequest),
        ("closed_session", ClosePreviewSessionResponse),
        ("new_note", CreateDesignNoteRequest),
        ("design_note", DesignNoteResponse),
        ("schedule_state", OrchestratorStateResponse),
        ("schedule_config", StartOrchestratorRequest),
        ("policy_check", PolicyCheckResponse),
        ("start", StartAgentRequest),
        ("decision", ResolveApprovalRequest),
    ):
        assert set(schemas[key]["properties"]) == set(model.model_fields)
    for key, model in (
        ("Rect", DesignBoundingRect),
        ("Viewport", DesignViewport),
        ("Hint", DesignSourceHint),
    ):
        assert set(schemas["new_note"]["$defs"][key]["properties"]) == set(model.model_fields)
    frames = {
        s["properties"]["type"]["const"]: set(s["properties"])
        for s in schemas["terminal_frame"]["oneOf"]
    }
    assert frames == {
        "input": set(TerminalInputFrame.model_fields),
        "resize": set(TerminalResizeFrame.model_fields),
    }
