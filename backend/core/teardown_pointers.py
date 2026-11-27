from __future__ import annotations

import asyncio
import os
from pathlib import Path
from typing import TYPE_CHECKING

from core.env_manifest import manifest_path, read_manifest_sync
from models.errors import HTTP_CONFLICT, ErrorCode, HarnessError

if TYPE_CHECKING:
    from core.worktree_registration import GitRunner


def _norm_path(path: Path) -> str:
    return os.path.normcase(os.path.abspath(str(path)))


def _read_pointer_target_sync(path: Path) -> Path | None:
    try:
        raw = os.readlink(path)
    except OSError:
        return None
    if os.name == "nt":
        if raw.startswith("\\\\?\\UNC\\"):
            raw = "\\\\" + raw[8:]
        elif raw.startswith("\\\\?\\"):
            raw = raw[4:]
    target = Path(raw)
    return target if target.is_absolute() else path.parent / target


def _is_repo_node_modules_pointer_sync(repo: Path, wt: Path, path: Path) -> bool:
    if _norm_path(path) != _norm_path(wt / "node_modules"):
        return False
    repo_nm = repo / "node_modules"
    if path.exists() and repo_nm.exists():
        return path.samefile(repo_nm)
    target = _read_pointer_target_sync(path)
    return target is not None and _norm_path(target) == _norm_path(repo.resolve() / "node_modules")


def is_repo_node_modules_pointer_sync(repo: Path, wt: Path) -> bool:
    nm = wt / "node_modules"
    return (os.path.islink(nm) or os.path.isjunction(nm)) and _is_repo_node_modules_pointer_sync(
        repo, wt, nm
    )


def _points_inside_wt_sync(path: Path, wt_resolved: Path) -> bool:
    target = _read_pointer_target_sync(path)
    if target is None:
        return False
    try:
        resolved = target.resolve(strict=False)
    except OSError:
        return False
    return resolved.is_relative_to(wt_resolved)


def _is_permitted_pointer_sync(repo: Path, wt: Path, path: Path, allow_node: bool) -> bool:
    if allow_node and _is_repo_node_modules_pointer_sync(repo, wt, path):
        return True
    return _points_inside_wt_sync(path, wt.resolve())


def _collect_external_pointers_sync(
    repo: Path, wt: Path, allow_graft: bool
) -> list[tuple[Path, str, bool]]:
    manifest, valid = read_manifest_sync(manifest_path(repo, wt.name))
    allow_node = allow_graft and (
        not valid or not manifest.links_known or "node_modules" in manifest.links
    )
    external: list[tuple[Path, str, bool]] = []
    pending = [wt]
    while pending:
        with os.scandir(pending.pop()) as entries:
            for entry in entries:
                path = Path(entry.path)
                if entry.is_symlink() or os.path.isjunction(path):
                    if not _is_permitted_pointer_sync(repo, wt, path, allow_node):
                        rel = path.relative_to(wt).as_posix()
                        external.append((path, rel, os.path.isjunction(path)))
                elif entry.is_dir(follow_symlinks=False):
                    pending.append(path)
    return external


def _parse_head_symlinks(ls_tree_out: str) -> frozenset[str]:
    symlinks: list[str] = []
    for entry in ls_tree_out.split("\0"):
        if not entry:
            continue
        meta, _, rel = entry.partition("\t")
        if rel and meta.startswith("120000 "):
            symlinks.append(rel)
    return frozenset(symlinks)


async def _verify_committed_symlinks(
    wt: Path, external: list[tuple[Path, str, bool]], git: GitRunner
) -> None:
    if any(is_junction for _, _, is_junction in external):
        bad = next(ptr for ptr, _, is_junction in external if is_junction)
        raise HarnessError(ErrorCode.CONFLICT, f"Unmanaged pointer: {bad}", HTTP_CONFLICT)
    code, out, err = await git(wt, ("ls-tree", "-r", "-z", "HEAD"), False)
    if code != 0 or err.strip():
        raise HarnessError(
            ErrorCode.CONFLICT, f"Unmanaged pointer: {external[0][0]}", HTTP_CONFLICT
        )
    head_symlinks = _parse_head_symlinks(out)
    for ptr_path, rel_posix, _ in external:
        if rel_posix not in head_symlinks:
            raise HarnessError(ErrorCode.CONFLICT, f"Unmanaged pointer: {ptr_path}", HTTP_CONFLICT)
        args = ("-c", "core.symlinks=true", "diff-index", "--quiet", "HEAD", "--", rel_posix)
        d_code, _, d_err = await git(wt, args, False)
        if d_code != 0 or d_err.strip():
            raise HarnessError(ErrorCode.CONFLICT, f"Unmanaged pointer: {ptr_path}", HTTP_CONFLICT)


async def verify_teardown_pointers(
    repo: Path, wt: Path, allow_graft: bool, git: GitRunner | None = None
) -> None:
    try:
        external = await asyncio.to_thread(_collect_external_pointers_sync, repo, wt, allow_graft)
    except OSError as exc:
        raise HarnessError(
            ErrorCode.CONFLICT, f"Cannot verify pointers: {exc}", HTTP_CONFLICT
        ) from exc
    if external:
        if git is None:
            from core.git_ops import run_git

            git = run_git
        await _verify_committed_symlinks(wt, external, git)
