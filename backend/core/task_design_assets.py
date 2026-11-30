import os
import stat
from pathlib import Path

from core.cdp_helpers import MAX_SCREENSHOT_BYTES
from core.fs_browser import has_symlink_component
from models.design_assets import DesignAssets
from models.errors import HTTP_CONFLICT, HTTP_FORBIDDEN, ErrorCode, HarnessError

MAX_NOTE_BYTES = 256 * 1024


def materialize_design_assets(repo: Path, worktree: Path, assets: DesignAssets) -> None:
    for rel, limit in ((assets.note, MAX_NOTE_BYTES), (assets.screenshot, MAX_SCREENSHOT_BYTES)):
        if not rel:
            continue
        if has_symlink_component(repo, rel) or has_symlink_component(worktree, rel):
            raise HarnessError(ErrorCode.FORBIDDEN, "Linked design attachment path", HTTP_FORBIDDEN)
        source, dest = repo / rel, worktree / rel
        with source.open("rb") as src:
            source_mode = os.fstat(src.fileno()).st_mode
            if not stat.S_ISREG(source_mode):
                raise ValueError("Expected a regular design attachment")
            data = src.read(limit + 1)
        if len(data) > limit:
            raise ValueError("Design attachment exceeds size limit")
        dest.parent.mkdir(parents=True, exist_ok=True)
        try:
            flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_BINARY", 0)
            with os.fdopen(os.open(dest, flags, source_mode & 0o600), "wb") as dst:
                dst.write(data)
        except FileExistsError as exc:
            raise HarnessError(
                ErrorCode.CONFLICT, "Design attachment already exists", HTTP_CONFLICT
            ) from exc
