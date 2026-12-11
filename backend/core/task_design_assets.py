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
        flags = os.O_RDONLY | getattr(os, "O_BINARY", 0) | getattr(os, "O_NOFOLLOW", 0)
        with os.fdopen(os.open(source, flags | getattr(os, "O_NONBLOCK", 0)), "rb") as src:
            st = os.fstat(src.fileno())
            if (
                not stat.S_ISREG(st.st_mode)
                or st.st_nlink != 1
                or has_symlink_component(repo, rel)
                or not os.path.samestat(st, source.lstat())
            ):
                raise ValueError("Expected a single-link regular design attachment")
            data = src.read(limit + 1)
        if len(data) > limit:
            raise ValueError("Design attachment exceeds size limit")
        dest.parent.mkdir(parents=True, exist_ok=True)
        try:
            flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_BINARY", 0)
            with os.fdopen(os.open(dest, flags, st.st_mode & 0o600), "wb") as dst:
                dst.write(data)
        except FileExistsError as exc:
            raise HarnessError(
                ErrorCode.CONFLICT, "Design attachment already exists", HTTP_CONFLICT
            ) from exc
