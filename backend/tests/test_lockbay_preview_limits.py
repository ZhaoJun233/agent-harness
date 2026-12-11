import asyncio
import json
from pathlib import Path
from urllib.parse import urlsplit

import httpx
import pytest
from tests.lockbay_servers import workspace_lane
from tests.preview_test_helpers import (
    init_git_repo,
    is_port_open,
    run_mock_upstream,
    sample_design_note_payload,
)
from tests.worktree_fixtures import link_dir

from models.preview import PreviewSessionInfo


@pytest.mark.parametrize("lane", ["python", "rust"])
async def test_pool_atomic_reuse_capacity_and_workspace_reclamation(
    tmp_path: Path, lane: str
) -> None:
    first, second = tmp_path / "first", tmp_path / "second"
    await init_git_repo(first)
    await init_git_repo(second)
    async with run_mock_upstream() as up, workspace_lane(lane, first, tmp_path / lane) as (c, ws):
        root = f"http://{c.base_url.netloc.decode()}/api/workspaces"
        other = (await c.post(root, json={"repo_root": str(second)})).json()["active_workspace_id"]
        other_base = f"{root}/{other}/preview/sessions"
        results = await asyncio.gather(
            *(c.post("preview/sessions", json={"target_url": f"{up.origin}/{i}"}) for i in range(6))
        )
        assert (
            all(r.is_success for r in results)
            and len({r.json()["session_id"] for r in results}) == 1
        )
        own = PreviewSessionInfo.model_validate(results[0].json())
        another = PreviewSessionInfo.model_validate(
            (await c.post(other_base, json={"target_url": up.origin})).json()
        )
        assert another.session_id != own.session_id and another.proxy_origin != own.proxy_origin
        for url in (
            own.proxy_origin,
            another.proxy_origin,
            f"http://localhost:{c.base_url.port}",
            "http://not-local.invalid:3211",
            "file:///fixture",
            "http://test@127.0.0.1:3211",
            "http://127.1:3211",
            "http://localhost",
        ):
            result = await c.post("preview/sessions", json={"target_url": url})
            assert result.status_code == 403 and result.json()["code"] == "FORBIDDEN"
        for port in (32001, 32002):
            assert (
                await c.post("preview/sessions", json={"target_url": f"http://localhost:{port}"})
            ).is_success
        assert (
            await c.post(other_base, json={"target_url": "http://localhost:32003"})
        ).status_code == 409
        assert (await c.delete(f"{other_base}/{own.session_id}")).status_code == 404
        assert (await c.delete(f"{root}/{other}")).is_success
        assert not await is_port_open(urlsplit(another.proxy_origin).port or 0)
        assert await is_port_open(urlsplit(own.proxy_origin).port or 0)
        observed = json.loads(await asyncio.wait_for(ws.recv(), 3))
        assert (
            observed["type"] == "workspaces_changed"
            and observed["payload"]["active_workspace_id"] == other
        )
        closed = json.loads(await asyncio.wait_for(ws.recv(), 3))
        assert closed["type"] == "workspaces_changed"
        assert all(w["workspace_id"] != other for w in closed["payload"]["workspaces"])
        proxy_port = urlsplit(own.proxy_origin).port or 0
    assert not await is_port_open(proxy_port)


@pytest.mark.parametrize("lane", ["python", "rust"])
async def test_proxy_foreign_origin_denied_even_with_cookie(tmp_path: Path, lane: str) -> None:
    repo = tmp_path / "repo"
    await init_git_repo(repo)
    async with (
        run_mock_upstream() as up,
        workspace_lane(lane, repo, tmp_path / lane) as (c, _),
        httpx.AsyncClient(trust_env=False) as browser,
    ):
        info = PreviewSessionInfo.model_validate(
            (await c.post("preview/sessions", json={"target_url": up.origin})).json()
        )
        assert (await browser.get(info.proxy_url)).is_success
        seen = len(up.seen_http_cookies)
        for origin in ("http://foreign.invalid", "null"):
            assert (
                await browser.post(info.proxy_origin + "/api/data", headers={"origin": origin})
            ).status_code == 403
        assert len(up.seen_http_cookies) == seen
        good = await browser.post(
            info.proxy_origin + "/api/data", headers={"origin": info.proxy_origin}
        )
        assert good.is_success


@pytest.mark.parametrize("lane", ["python", "rust"])
async def test_note_refuses_linked_directory_and_cross_session_capture(
    tmp_path: Path, lane: str
) -> None:
    root = tmp_path / "repo"
    await init_git_repo(root)
    outside = tmp_path / "external"
    outside.mkdir()
    async with workspace_lane(lane, root, tmp_path / lane) as (c, _):
        p = sample_design_note_payload()
        wrong = {**p, "session_id": "prv-missing", "include_screenshot": True}
        assert (await c.post("preview/design-note", json=wrong)).status_code == 404
        for patch in (
            {"page_url": "javascript:invalid"},
            {"viewport": {"width": 17000, "height": 1}},
            {"bounding_rect": {"x": 0, "y": 10, "width": -10, "height": 0}},
        ):
            r = await c.post("preview/design-note", json={**p, **patch})
            assert r.status_code == 400 and r.json()["code"] == "VALIDATION_ERROR"
        reserved = await c.post(
            "preview/design-note",
            json={
                **p,
                "page_url": f"http://127.0.0.1:{c.base_url.port}/",
                "include_cdp_logs": True,
            },
        )
        assert reserved.status_code == 403 and not (root / ".harness/design-notes").exists()
        await link_dir(root / ".harness/design-notes", outside)
        reply = await c.post("preview/design-note", json=p)
        assert reply.status_code == 403 and list(outside.iterdir()) == []


async def test_wire_error_details_and_text_rendering_match(tmp_path: Path) -> None:
    root = tmp_path / "project"
    await init_git_repo(root)
    rows: list[list[object]] = []
    for lane in ("python", "rust"):
        async with workspace_lane(lane, root, tmp_path / lane) as (c, _):
            out: list[object] = []
            for payload in (
                {},
                {"target_url": None},
                {"target_url": "   "},
                {"target_url": "https://localhost:80"},
                {"target_url": "http://localhost:65536"},
                {"target_url": "x" * 2049},
                {"target_url": "http://[invalid"},
            ):
                r = await c.post("preview/sessions", json=payload)
                out.append((r.status_code, r.json()))
            p = sample_design_note_payload()
            invalid_bodies: tuple[object, ...] = ({}, [], {"viewport": []}, {"source_hint": {}})
            for raw_body in invalid_bodies:
                error = await c.post("preview/design-note", json=raw_body)
                assert error.status_code == 400
                out.append(error.json())
            patches: tuple[dict[str, object], ...] = (
                {"selector": ""},
                {"selector": "x" * 2049},
                {"scroll_y": 1_000_001},
                {"scroll_y": 1.5, "include_screenshot": 2, "source_hint": {}},
                {"viewport": {"width": -1, "height": 5}},
                {"viewport": {"width": "bad", "height": 5}},
                {"page_url": "http:incomplete", "computed_styles": {"color": None}},
                {"computed_styles": {"a": "b" * 513}},
            )
            for patch in patches:
                r = await c.post("preview/design-note", json={**p, **patch})
                out.append((r.status_code, r.json()))
            note = (
                await c.post(
                    "preview/design-note",
                    json={
                        **p,
                        "page_url": "https://example.invalid/path",
                        "viewport": {"width": "1280", "height": 800.0},
                        "include_screenshot": "off",
                        "scroll_y": "0",
                    },
                )
            ).json()
            md = (root / note["rel_path"]).read_text(encoding="utf-8").splitlines()
            id_ = note["note_id"]
            out.append(
                [
                    line.replace(id_, "NOTE")
                    for line in md
                    if not line.startswith("- **Created At**:")
                ]
            )
            out.append(
                {k: v.replace(id_, "NOTE") if isinstance(v, str) else v for k, v in note.items()}
            )
            rows.append(out)
    assert rows[0] == rows[1]
