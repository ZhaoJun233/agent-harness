from __future__ import annotations

import asyncio
import os
import stat
from collections.abc import Sequence
from pathlib import Path
from typing import TYPE_CHECKING

from core.env_manifest import manifest_path, read_manifest_sync
from models.errors import HTTP_CONFLICT, ErrorCode, HarnessError

if TYPE_CHECKING:
    from core.worktree_registration import GitRunner


def _rmdir_clear_readonly_sync(path: str | Path) -> None:
    try:
        os.rmdir(path)
    except PermissionError:
        if os.name != "nt":
            raise
        os.chmod(path, stat.S_IWRITE)
        os.rmdir(path)


def unlink_pointer_sync(path: str | Path) -> bool:
    if os.path.islink(path):
        if os.name == "nt":
            if os.path.isdir(path):
                _rmdir_clear_readonly_sync(path)
            else:
                try:
                    os.unlink(path)
                except PermissionError:
                    os.chmod(path, stat.S_IWRITE)
                    os.unlink(path)
                except OSError:
                    _rmdir_clear_readonly_sync(path)
        else:
            os.unlink(path)
        return True
    if os.path.isjunction(path):
        _rmdir_clear_readonly_sync(path)
        return True
    return False


def dir_identity_sync(path: Path) -> tuple[int, int] | None:
    if os.path.islink(path) or os.path.isjunction(path):
        return None
    try:
        st = os.lstat(path)
    except OSError:
        return None
    if not stat.S_ISDIR(st.st_mode) or st.st_ino == 0:
        return None
    return (st.st_dev, st.st_ino)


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
    except (OSError, RuntimeError):
        return False
    return resolved.is_relative_to(wt_resolved)


def _scan_pointers_sync(
    repo: Path, wt: Path, allow_graft: bool
) -> tuple[list[tuple[Path, str, bool]], list[Path]]:
    manifest, valid = read_manifest_sync(manifest_path(repo, wt.name))
    allow_node = allow_graft and (
        not valid or not manifest.links_known or "node_modules" in manifest.links
    )
    wt_resolved = wt.resolve()
    external: list[tuple[Path, str, bool]] = []
    internal: list[Path] = []
    pending = [wt]
    while pending:
        with os.scandir(pending.pop()) as entries:
            for entry in entries:
                path = Path(entry.path)
                if entry.is_symlink() or os.path.isjunction(path):
                    if allow_node and _is_repo_node_modules_pointer_sync(repo, wt, path):
                        continue
                    if _points_inside_wt_sync(path, wt_resolved):
                        internal.append(path)
                    else:
                        rel = path.relative_to(wt).as_posix()
                        external.append((path, rel, os.path.isjunction(path)))
                elif entry.is_dir(follow_symlinks=False):
                    pending.append(path)
    return external, internal


def _unlink_pointers_sync(pointers: Sequence[Path]) -> None:
    # 校验全部通过后先于 git worktree remove 断链，防悬空 Junction 或部分删除残留已提交 symlink 死锁
    for ptr in sorted(pointers, key=lambda p: len(p.parts), reverse=True):
        unlink_pointer_sync(ptr)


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


async def _verify_external_pointers(
    wt: Path, external: list[tuple[Path, str, bool]], git: GitRunner | None, allow_committed: bool
) -> None:
    if not external:
        return
    if not allow_committed:
        raise HarnessError(
            ErrorCode.CONFLICT, f"Unmanaged pointer: {external[0][0]}", HTTP_CONFLICT
        )
    if git is None:
        from core.git_ops import run_git

        git = run_git
    await _verify_committed_symlinks(wt, external, git)


async def verify_teardown_pointers(
    repo: Path, wt: Path, allow_graft: bool, git: GitRunner | None = None
) -> None:
    try:
        external, _ = await asyncio.to_thread(_scan_pointers_sync, repo, wt, allow_graft)
    except OSError as exc:
        raise HarnessError(
            ErrorCode.CONFLICT, f"Cannot verify pointers: {exc}", HTTP_CONFLICT
        ) from exc
    await _verify_external_pointers(wt, external, git, allow_committed=True)


async def prepare_teardown_pointers(
    repo: Path, wt: Path, git: GitRunner | None = None, allow_committed: bool = True
) -> None:
    try:
        external, internal = await asyncio.to_thread(_scan_pointers_sync, repo, wt, False)
    except OSError as exc:
        raise HarnessError(
            ErrorCode.CONFLICT, f"Cannot verify pointers: {exc}", HTTP_CONFLICT
        ) from exc
    await _verify_external_pointers(wt, external, git, allow_committed=allow_committed)
    to_unlink = [*internal, *(ptr for ptr, _, _ in external)]
    if to_unlink:
        try:
            await asyncio.to_thread(_unlink_pointers_sync, to_unlink)
        except OSError as exc:
            raise HarnessError(
                ErrorCode.CONFLICT, f"Cannot unlink pointer: {exc}", HTTP_CONFLICT
            ) from exc
