import re
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

import pytest
from PIL import Image
from tests.lockbay_servers import workspace_lane
from tests.preview_test_helpers import init_git_repo, run_mock_upstream, sample_design_note_payload

from models.preview import DesignNoteResponse, PreviewSessionInfo


@pytest.mark.parametrize("lane", ["python", "rust"])
async def test_design_note_and_prompt_do_not_persist_preview_credentials(
    tmp_path: Path, lane: str
) -> None:
    repo = tmp_path / "project space"
    await init_git_repo(repo)
    async with workspace_lane(lane, repo, tmp_path / lane) as (api, _):
        session = PreviewSessionInfo.model_validate(
            (
                await api.post(
                    "preview/sessions", json={"target_url": "http://127.0.0.1:39213/settings"}
                )
            ).json()
        )
        auth = parse_qs(urlsplit(session.proxy_url).query)["__harness_preview_token"][0]
        payload = {
            **sample_design_note_payload(),
            "page_url": session.proxy_url,
            "session_id": session.session_id,
            "console_errors": [f"preview {auth} {session.session_token}"],
            "outer_html": "<button>```literal</button>",
            "source_hint": {"file_name": "private/.env.local/raw", "line_number": 1},
        }
        r = await api.post("preview/design-note", json=payload)
        assert r.status_code == 200, r.text
        note = DesignNoteResponse.model_validate(r.json())
        assert re.fullmatch(r"\.harness/design-notes/dn-[a-f0-9]{12}\.md", note.rel_path)
        assert note.capture_status == "skipped" and not note.screenshot_rel_path
        md = (repo / note.rel_path).read_text(encoding="utf-8")
        assert "````html\n<button>```literal" in md and "## Computed Styles" in md
        for text in (md, r.text):
            assert (
                auth not in text and session.session_token not in text and ".env.local" not in text
            )
        assert all(not ch.isascii() or ch.isprintable() for ch in note.terminal_prompt)
        assert (
            note.rel_path in note.task_prompt
            and str(repo).replace("\\", "/") in note.terminal_prompt
        )
        assert not list((repo / ".harness/design-notes").glob("*.tmp"))


@pytest.mark.parametrize("lane", ["python", "rust"])
async def test_real_cdp_cropped_pixels_and_console(tmp_path: Path, lane: str) -> None:
    repo = tmp_path / "repo"
    await init_git_repo(repo)
    async with (
        run_mock_upstream() as upstream,
        workspace_lane(lane, repo, tmp_path / lane) as (api, _),
    ):
        status = (await api.get("preview/cdp-status")).json()
        if not status["available"]:
            pytest.skip("No native browser on this host")
        info = PreviewSessionInfo.model_validate(
            (
                await api.post(
                    "preview/sessions", json={"target_url": upstream.origin + "/cdp-smoke"}
                )
            ).json()
        )
        req = {
            **sample_design_note_payload(),
            "page_url": info.proxy_url,
            "session_id": info.session_id,
            "bounding_rect": {"x": 24, "y": 24, "width": 140, "height": 44},
            "scroll_y": 900,
            "include_screenshot": True,
            "include_cdp_logs": True,
        }
        res = await api.post("preview/design-note", json=req, timeout=30)
        assert res.status_code == 200, res.text
        n = DesignNoteResponse.model_validate(res.json())
        assert n.capture_status == "captured" and n.screenshot_rel_path, n.capture_warning
        assert re.fullmatch(
            r"\.harness/design-captures/cap-[a-f0-9]{12}\.png", n.screenshot_rel_path
        )
        with Image.open(repo / n.screenshot_rel_path) as img:
            assert img.size == (172, 76) and img.convert("RGB").getpixel((30, 30)) == (225, 29, 72)
        assert any("cdp-boom" in s for s in n.cdp_console_errors)
        assert n.screenshot_rel_path in (repo / n.rel_path).read_text(encoding="utf-8")
        assert (await api.delete(f"preview/sessions/{info.session_id}")).is_success
