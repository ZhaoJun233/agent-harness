from pathlib import Path

from core.cdp_capture import CdpCaptureRequest, capture_design_context
from core.preview_notes import write_design_note
from core.preview_proxy import PreviewProxyManager, resolve_capture_target_url
from models.preview import CreateDesignNoteRequest, DesignNoteResponse


class DesignNoteService:
    def __init__(self, root: Path, workspace_id: str, preview: PreviewProxyManager) -> None:
        self._root, self._ws, self._preview = root, workspace_id, preview

    async def create(self, body: CreateDesignNoteRequest) -> DesignNoteResponse:
        capture = None
        if body.include_screenshot or body.include_cdp_logs:
            target = resolve_capture_target_url(
                self._preview, self._ws, body.session_id, body.page_url
            )
            capture = await capture_design_context(
                CdpCaptureRequest(
                    repo_root=self._root,
                    target_url=target,
                    viewport=body.viewport,
                    bounding_rect=body.bounding_rect,
                    include_screenshot=body.include_screenshot,
                    include_logs=body.include_cdp_logs,
                    get_blocked_ports=lambda: self._preview.blocked_ports,
                    scroll_x=body.scroll_x,
                    scroll_y=body.scroll_y,
                ),
                self._preview.cdp_semaphore,
            )
        return await write_design_note(self._root, body, capture)
