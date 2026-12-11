from pathlib import Path
from urllib.parse import urlsplit

from core.cdp_capture import CdpCaptureRequest, capture_design_context
from core.design_redaction import clean_note, scrub
from core.preview_notes import write_design_note
from core.preview_proxy import PreviewProxyManager, resolve_capture_target_url
from core.runtime_guard import await_uninterruptible
from models.preview import CreateDesignNoteRequest, DesignNoteResponse


class DesignNoteService:
    def __init__(self, root: Path, workspace_id: str, preview: PreviewProxyManager) -> None:
        self._root, self._ws, self._preview = root, workspace_id, preview

    async def create(self, body: CreateDesignNoteRequest) -> DesignNoteResponse:
        keys = self._preview.credentials
        if not (body.include_screenshot or body.include_cdp_logs):
            return await write_design_note(self._root, clean_note(body, keys))
        target = resolve_capture_target_url(self._preview, self._ws, body.session_id, body.page_url)
        request = CdpCaptureRequest(
            repo_root=self._root,
            target_url=target,
            viewport=body.viewport,
            bounding_rect=body.bounding_rect,
            include_screenshot=body.include_screenshot,
            include_logs=body.include_cdp_logs,
            get_blocked_ports=lambda: self._preview.blocked_ports,
            reserve_debugger=self._preview.captures.reserve,
            defer_publish=True,
            scroll_x=body.scroll_x,
            scroll_y=body.scroll_y,
        )

        async def capture_and_save() -> DesignNoteResponse:
            capture = await capture_design_context(request, self._preview.cdp_semaphore)
            capture = capture.model_copy(
                update={
                    "console_errors": tuple(scrub(s, keys) for s in capture.console_errors),
                    "network_errors": tuple(scrub(s, keys) for s in capture.network_errors),
                }
            )
            return await await_uninterruptible(
                write_design_note(self._root, clean_note(body, keys), capture)
            )

        with self._preview.captures.target(urlsplit(target).port or 0):
            owners = (self._ws, body.session_id) if body.session_id else (self._ws,)
            return await self._preview.captures.run(owners, capture_and_save())
