"""Batch 2 P1 对抗复审定向回归测试：Origin 收紧、HTTP/WS 边界、PTY 流与热切清理。"""

from __future__ import annotations

import asyncio
import sys
from pathlib import Path
from types import MappingProxyType

import pytest
from httpx import ASGITransport, AsyncClient
from main import create_app
from starlette.testclient import TestClient

from core.fs_browser import browse_directory
from core.git_ops import git_commit_args, run_git
from core.pty_stream import (
    BoundedTextCapture,
    make_utf8_incremental_decoder,
    strip_winpty_keepalive_chunk,
)
from core.recent_store import record_recent_workspace
from core.task_logger import delete_task_log, read_clean_task_log
from models.errors import ErrorCode, HarnessError

DESKTOP_HEADERS = MappingProxyType({"X-Harness-Client": "desktop-ui"})


def _seed_repo_sync(repo: Path) -> None:
    repo.mkdir(parents=True, exist_ok=True)
    (repo / "app.py").write_text("ok = True\n", encoding="utf-8")


async def _init_repo(repo: Path) -> None:
    await asyncio.to_thread(_seed_repo_sync, repo)
    await run_git(repo, ("init", "-b", "main"))
    await run_git(repo, ("config", "user.name", "Tester"))
    await run_git(repo, ("config", "user.email", "tester@example.com"))
    await run_git(repo, ("add", "app.py"))
    identity = await git_commit_args(repo)
    await run_git(repo, (*identity, "commit", "-m", "init"))


async def test_p1_prod_origin_and_http_json_errors_and_pid_validation(tmp_path: Path) -> None:
    repo = tmp_path / "repo"
    await _init_repo(repo)
    app = create_app(repo, parent_pid=9999)

    async with (
        app.router.lifespan_context(app),
        AsyncClient(transport=ASGITransport(app=app), base_url="http://127.0.0.1") as client,
    ):
        ws_id = (await client.get("/api/health")).json()["active_workspace_id"]
        bad_pid = await client.get(
            f"/api/workspaces/{ws_id}/tasks",
            headers={"X-Harness-Client": "desktop-ui", "X-Harness-Parent-Pid": "0"},
        )
        assert bad_pid.status_code == 400
        assert bad_pid.json()["code"] == "VALIDATION_ERROR"

        not_found_route = await client.get("/api/nonexistent-route", headers=DESKTOP_HEADERS)
        assert not_found_route.status_code == 404
        assert not_found_route.json()["code"] == "NOT_FOUND"

        unknown_agent = await client.post(
            "/api/policy/check",
            headers={"X-Harness-Client": "cli-hook"},
            json={
                "agent_id": "forged-slot",
                "task_id": None,
                "command": "pytest -q",
                "cwd": str(repo),
            },
        )
        assert unknown_agent.status_code == 403


def test_p1_ws_binary_frame_graceful_close(tmp_path: Path) -> None:
    repo = tmp_path / "repo"
    asyncio.run(_init_repo(repo))
    app = create_app(repo, allow_dev_origin=True)
    with (
        TestClient(app) as client,
        client.websocket_connect("/ws/events", headers={"origin": "http://localhost:5173"}) as ws,
    ):
        ws.send_bytes(b"\x00\x01\x02")


def test_p1_pty_stream_bounded_utf8_and_keepalive_split() -> None:
    cap = BoundedTextCapture(max_chars=16)
    cap.append("1234567890")
    cap.append("abcdefghij")
    assert len(cap.render()) <= 16
    assert cap.render().endswith("abcdefghij")

    dec = make_utf8_incremental_decoder()
    ch_bytes = "中".encode()
    p1 = dec.decode(ch_bytes[:2], final=False)
    p2 = dec.decode(ch_bytes[2:], final=False) + dec.decode(b"", final=True)
    assert p1 + p2 == "中"

    c1, tail = strip_winpty_keepalive_chunk("hello 0011", "", "0011Ignore")
    c2, tail2 = strip_winpty_keepalive_chunk("Ignore world", tail, "0011Ignore")
    assert c1 + c2 + tail2 == "hello  world"


async def test_p1_fs_browser_unc_recent_dir_and_log_prompt_cleanup(tmp_path: Path) -> None:
    if sys.platform == "win32":
        with pytest.raises(HarnessError) as exc_info:
            await browse_directory("\\\\evil-server\\share")
        assert exc_info.value.code == ErrorCode.VALIDATION_ERROR

    recent_dir = tmp_path / "recent_dir.json"
    await asyncio.to_thread(recent_dir.mkdir)
    merged = await asyncio.wait_for(
        record_recent_workspace(recent_dir, str(tmp_path), [], 8), timeout=1.0
    )
    assert str(tmp_path) in merged

    repo = tmp_path / "repo2"
    big_log = repo / ".harness" / "logs" / "task1.log"
    prompt_file = repo / ".harness" / "prompts" / "task1.md"

    def _seed_logs() -> None:
        big_log.parent.mkdir(parents=True)
        prompt_file.parent.mkdir(parents=True)
        big_log.write_bytes(b"prefix\n" + (b"line\n" * 130_000))
        prompt_file.write_text("secret prompt\n", encoding="utf-8")

    await asyncio.to_thread(_seed_logs)
    cleaned = await read_clean_task_log(repo, "task1")
    assert cleaned.startswith("[... earlier log truncated ...]")
    await delete_task_log(repo, "task1")
    assert not await asyncio.to_thread(big_log.exists)
    assert not await asyncio.to_thread(prompt_file.exists)


async def test_p2_prod_openapi_disabled_and_validation_error_redacted(tmp_path: Path) -> None:
    repo = tmp_path / "repo_p2"
    await _init_repo(repo)
    prod_app = create_app(repo)
    async with (
        prod_app.router.lifespan_context(prod_app),
        AsyncClient(transport=ASGITransport(app=prod_app), base_url="http://127.0.0.1") as client,
    ):
        for doc_path in ("/openapi.json", "/docs", "/redoc"):
            res = await client.get(doc_path)
            assert res.status_code == 404
        ws_id = (await client.get("/api/health")).json()["active_workspace_id"]
        bad = await client.post(
            f"/api/workspaces/{ws_id}/tasks",
            headers=DESKTOP_HEADERS,
            json={"title": "   ", "prompt": "ok", "depends_on": "SECRET_INPUT_SHOULD_NOT_ECHO"},
        )
        assert bad.status_code == 400
        body = bad.json()
        assert body["code"] == "VALIDATION_ERROR"
        assert "SECRET_INPUT_SHOULD_NOT_ECHO" not in body["message"]

    dev_app = create_app(repo, allow_dev_origin=True)
    async with (
        dev_app.router.lifespan_context(dev_app),
        AsyncClient(transport=ASGITransport(app=dev_app), base_url="http://127.0.0.1") as client,
    ):
        assert (await client.get("/openapi.json")).status_code == 200
