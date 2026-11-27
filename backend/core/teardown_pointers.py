import asyncio
import os
from pathlib import Path

from core.env_manifest import manifest_path, read_manifest_sync
from models.errors import HTTP_CONFLICT, ErrorCode, HarnessError


def _verify_pointers_sync(repo: Path, wt: Path, allow_graft: bool) -> None:
    manifest, valid = read_manifest_sync(manifest_path(repo, wt.name))
    allow_node = allow_graft and (
        not valid or not manifest.links_known or "node_modules" in manifest.links
    )
    pending = [wt]
    while pending:
        with os.scandir(pending.pop()) as entries:
            for entry in entries:
                path = Path(entry.path)
                if entry.is_symlink() or os.path.isjunction(path):
                    if (
                        allow_node
                        and path == wt / "node_modules"
                        and path.samefile(repo / "node_modules")
                    ):
                        continue
                    raise HarnessError(
                        ErrorCode.CONFLICT, f"Unmanaged pointer: {path}", HTTP_CONFLICT
                    )
                if entry.is_dir(follow_symlinks=False):
                    pending.append(path)


async def verify_teardown_pointers(repo: Path, wt: Path, allow_graft: bool) -> None:
    try:
        await asyncio.to_thread(_verify_pointers_sync, repo, wt, allow_graft)
    except OSError as exc:
        raise HarnessError(
            ErrorCode.CONFLICT, f"Cannot verify pointers: {exc}", HTTP_CONFLICT
        ) from exc
