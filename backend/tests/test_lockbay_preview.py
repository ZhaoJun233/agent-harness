"""Drive the Python and Rust listeners against the same real local development server."""

import asyncio
import json
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

import httpx
import pytest
from tests.lockbay_servers import workspace_lane
from tests.preview_test_helpers import init_git_repo, is_port_open, run_mock_upstream
from websockets.asyncio.client import connect
from websockets.exceptions import ConnectionClosed, InvalidStatus
from websockets.typing import Origin

from models.preview import ClosePreviewSessionResponse, PreviewSessionInfo


@pytest.mark.parametrize("lane", ["python", "rust"])
async def test_session_proxy_http_ws_and_close(tmp_path: Path, lane: str) -> None:
    repo = tmp_path / "repo"
    await init_git_repo(repo)
    async with (
        run_mock_upstream() as upstream,
        workspace_lane(lane, repo, tmp_path / lane) as (api, events),
        httpx.AsyncClient(trust_env=False) as browser,
    ):
        sessions = "preview/sessions"
        listed = await api.get(sessions)
        assert listed.status_code == 200 and listed.json() == []
        create = await api.post(sessions, json={"target_url": upstream.origin + "/?initial=1"})
        assert create.status_code == 200, create.text
        info = PreviewSessionInfo.model_validate(create.json())
        again = await api.post(sessions, json={"target_url": upstream.origin + "/page?next=2#ui"})
        updated = PreviewSessionInfo.model_validate(again.json())
        assert updated.session_id == info.session_id and updated.session_token == info.session_token
        assert updated.created_at == info.created_at and updated.proxy_url.endswith("#ui")
        assert (await api.get(sessions)).json() == [again.json()]
        port = urlsplit(info.proxy_origin).port
        assert port and await is_port_open(port)
        key = "__harness_preview_token"
        token = parse_qs(urlsplit(info.proxy_url).query)[key][0]
        assert token != info.session_token and info.workspace_id in api.base_url.path
        assert (await browser.get(info.proxy_origin)).status_code == 403
        assert (
            await browser.get(info.proxy_url, headers={"Host": "wrong.invalid"})
        ).status_code == 403
        entry = await browser.get(info.proxy_url)
        assert entry.status_code == 200 and 'data-harness-bridge="design-mode-bridge"' in entry.text
        assert info.session_token in entry.text and token not in entry.text
        assert (
            "HttpOnly" in entry.headers["set-cookie"]
            and "'sha256-" in entry.headers["content-security-policy"]
        )
        assert "x-frame-options" not in entry.headers
        data = await browser.get(
            info.proxy_origin + "/api/data?raw&foo=%2F", headers={"Referer": info.proxy_url}
        )
        assert data.json()["qs"] == "raw&foo=%2F" and token not in str(data.json())
        assert (await browser.get(info.proxy_origin + "/redirect-internal")).headers[
            "location"
        ] == "/done?ok=1"
        assert (await browser.get(info.proxy_origin + "/redirect-evil")).status_code == 403
        assert (await browser.get(info.proxy_origin + "/redirect-backslash")).status_code == 403
        ws_url = info.proxy_origin.replace("http:", "ws:") + "/hmr"
        with pytest.raises((InvalidStatus, ConnectionClosed)):
            async with connect(ws_url, origin=Origin("http://invalid.example"), proxy=None):
                pass
        async with connect(ws_url, origin=Origin(info.proxy_origin), proxy=None) as ws:
            await ws.send("probe")
            assert await ws.recv() == "hmr:probe"
            await ws.send(b"binary")
            assert await ws.recv() == b"bin:binary"
            deleted = await api.delete(f"{sessions}/{info.session_id}")
            assert ClosePreviewSessionResponse.model_validate(deleted.json()).closed
            with pytest.raises(ConnectionClosed):
                await asyncio.wait_for(ws.recv(), 5)
        assert not await is_port_open(port) and (await api.get(sessions)).json() == []
        assert (await api.delete(f"{sessions}/{info.session_id}")).status_code == 404
        # Preview sessions do not emit task/workspace events. A real event fences the stream.
        await api.post("tasks", json={"title": "fence", "prompt": "fence"})
        assert json.loads(await asyncio.wait_for(events.recv(), 5))["type"] == "task_updated"
