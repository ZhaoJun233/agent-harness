import asyncio
import json
from pathlib import Path

import httpx
import pytest
from tests.lockbay_servers import workspace_lane
from tests.lockbay_terminal import drained, pending
from tests.worktree_fixtures import init_repo

from core.open_workspaces_store import compute_workspace_id
from models.requests import PolicyCheckResponse


@pytest.mark.parametrize("lane", ["python", "rust"])
async def test_hook_scope_decision_and_disconnect(tmp_path: Path, lane: str) -> None:
    repo = tmp_path / "repo"
    await init_repo(repo)
    async with workspace_lane(lane, repo, tmp_path / lane) as (c, _):
        url = f"http://{c.base_url.netloc.decode()}/api/policy/check"
        body = {"agent_id": "agent-1", "cwd": str(repo), "command": "git status"}
        headers = {"X-Harness-Client": "cli-hook"}
        assert (
            await c.post(url, json=body, headers={"X-Harness-Client": "other"})
        ).status_code == 403
        assert (await c.post("agents/agent-1/kill", headers=headers)).status_code == 403
        for override in ({"workspace_id": "missing"}, {"agent_id": "unknown"}):
            assert (
                await c.post(url, json={**body, **override}, headers=headers)
            ).status_code == 403
        for command, allowed, level in (
            ("git status", True, "SAFE"),
            ("shutdown --help", False, "BLOCKED"),
        ):
            r = await c.post(url, json={**body, "command": command}, headers=headers)
            assert r.status_code == 200, r.text
            d = PolicyCheckResponse.model_validate(r.json())
            assert d.risk_level == level and d.allowed is allowed and d.reason
        body.update(command="git -c color.ui=false status", workspace_id=compute_workspace_id(repo))
        for allow in (False, True):
            request = asyncio.create_task(c.post(url, json=body, headers=headers))
            p = await pending(c)
            assert (
                p.cwd == str(repo) and p.action_type == "git_config_override" and p.task_id is None
            )
            assert (
                await c.post(f"approvals/{p.request_id}", json={"approved": allow})
            ).status_code == 200
            result = PolicyCheckResponse.model_validate((await request).json())
            assert result.risk_level == "REQUIRES_APPROVAL" and result.allowed is allow
        await disconnect_hook(c, url, body)


async def disconnect_hook(c: httpx.AsyncClient, url: str, body: dict[str, str]) -> None:
    target = httpx.URL(url)
    _, tx = await asyncio.open_connection(target.host, target.port)
    data = json.dumps(body).encode()
    header = (
        f"POST /api/policy/check HTTP/1.1\r\nHost: {target.netloc.decode()}\r\n"
        "X-Harness-Client: cli-hook\r\nContent-Type: application/json\r\n"
        f"Content-Length: {len(data)}\r\n\r\n"
    ).encode()
    try:
        tx.write(header + data)
        await tx.drain()
        p = await pending(c)
    finally:
        tx.close()
        await tx.wait_closed()
    await drained(c)
    assert (await c.post(f"approvals/{p.request_id}", json={"approved": True})).status_code == 404
