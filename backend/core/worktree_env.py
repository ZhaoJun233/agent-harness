"""Git Worktree 隔离舱依赖与环境变量秒级嫁接及安全指针拆解纯函数。"""

from __future__ import annotations

import asyncio
import os
import shutil
import stat
from contextlib import suppress
from pathlib import Path

from core.env_manifest import (
    EnvManifest,
    is_safe_rel_entry,
    manifest_path,
    read_manifest_sync,
    write_manifest_sync,
)
from core.env_manifest import (
    has_owned_branch_manifest as has_owned_branch_manifest,
)
from core.env_manifest import (
    is_private_env_name as is_private_env_name,
)
from models.errors import HTTP_CONFLICT, ErrorCode, HarnessError

UNGRAFT_MAX_RETRIES = 4
WIN_CREATE_NO_WINDOW = 0x08000000


def _is_link_or_junction(path: Path) -> bool:
    return os.path.islink(path) or os.path.isjunction(path)


def unlink_pointer_sync(path: str | Path) -> bool:
    if os.path.islink(path):
        if os.name == "nt":
            if os.path.isdir(path):
                os.rmdir(path)
            else:
                try:
                    os.unlink(path)
                except OSError:
                    os.rmdir(path)
        else:
            os.unlink(path)
        return True
    if os.path.isjunction(path):
        os.rmdir(path)
        return True
    return False


def _copy_local_env_files_sync(repo_root: Path, worktree_path: Path) -> list[str]:
    copied: list[str] = []
    with os.scandir(repo_root) as it:
        for entry in it:
            if not is_private_env_name(entry.name) or not entry.is_file(follow_symlinks=False):
                continue
            dst = worktree_path / entry.name
            if dst.exists() or _is_link_or_junction(dst):
                continue
            shutil.copyfile(entry.path, dst)
            copied.append(entry.name)
    return sorted(copied)


def _fallback_grafted_sync(repo_root: Path) -> tuple[tuple[str, ...], tuple[str, ...]]:
    links = ("node_modules",) if (repo_root / "node_modules").is_dir() else ()
    if not repo_root.is_dir():
        return links, ()
    with os.scandir(repo_root) as it:
        envs = sorted(
            e.name for e in it if is_private_env_name(e.name) and e.is_file(follow_symlinks=False)
        )
    return links, tuple(envs)


def _can_link_node_modules_sync(src: Path, dst: Path) -> bool:
    return src.is_dir() and not dst.exists() and not _is_link_or_junction(dst)


async def _link_node_modules(repo_root: Path, worktree_path: Path) -> bool:
    src = repo_root / "node_modules"
    dst = worktree_path / "node_modules"
    if not await asyncio.to_thread(_can_link_node_modules_sync, src, dst):
        return False
    resolved_src = await asyncio.to_thread(src.resolve)
    if os.name != "nt":
        await asyncio.to_thread(os.symlink, str(resolved_src), str(dst), True)
        return True
    comspec = os.environ.get("COMSPEC", "cmd.exe")
    proc = await asyncio.create_subprocess_exec(
        comspec,
        "/c",
        "mklink",
        "/J",
        str(dst),
        str(resolved_src),
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
        creationflags=WIN_CREATE_NO_WINDOW,
    )
    try:
        _, stderr = await proc.communicate()
    except BaseException:
        with suppress(ProcessLookupError):
            proc.kill()
        await asyncio.shield(proc.wait())
        raise
    if proc.returncode != 0:
        detail = stderr.decode("utf-8", errors="replace").strip()
        raise HarnessError(ErrorCode.PROCESS_ERROR, f"Failed to create Junction: {detail}")
    return True


async def graft_worktree_env(
    repo_root: Path, worktree_id: str, worktree_path: Path, base_commit: str
) -> tuple[str, ...]:
    links: list[str] = []
    if await _link_node_modules(repo_root, worktree_path):
        links.append("node_modules")
    copied_files = await asyncio.to_thread(_copy_local_env_files_sync, repo_root, worktree_path)
    await asyncio.to_thread(
        write_manifest_sync,
        manifest_path(repo_root, worktree_id),
        EnvManifest(
            worktree_id=worktree_id,
            base_commit=base_commit,
            links=tuple(links),
            copied_files=tuple(copied_files),
            branch_owned=True,
        ),
    )
    return tuple([*links, *copied_files])


def _load_manifest_sync(repo_root: Path, worktree_id: str) -> tuple[str | None, frozenset[str]]:
    manifest, valid = read_manifest_sync(manifest_path(repo_root, worktree_id))
    if valid and manifest.links_known:
        safe_links = [item for item in manifest.links if is_safe_rel_entry(item)]
        safe_copied = [item for item in manifest.copied_files if is_safe_rel_entry(item)]
        return manifest.base_commit or None, frozenset([*safe_links, *safe_copied])
    fb_links, fb_copied = _fallback_grafted_sync(repo_root)
    base_commit = manifest.base_commit or None if valid else None
    return base_commit, frozenset([*fb_links, *fb_copied])


async def load_env_manifest(repo_root: Path, worktree_id: str) -> tuple[str | None, frozenset[str]]:
    return await asyncio.to_thread(_load_manifest_sync, repo_root, worktree_id)


def _remove_copied_file_sync(target: Path) -> None:
    if not unlink_pointer_sync(target) and target.is_file():
        with suppress(OSError):
            os.chmod(target, stat.S_IWRITE)
        os.unlink(target)


def _clear_worktree_links_sync(
    wt_path: Path, links: tuple[str, ...], copied: tuple[str, ...], sweep_all: bool
) -> None:
    for rel in links:
        if is_safe_rel_entry(rel):
            unlink_pointer_sync(wt_path / rel)
    for rel in copied:
        if is_safe_rel_entry(rel):
            _remove_copied_file_sync(wt_path / rel)
    if not sweep_all or not wt_path.is_dir():
        return
    with os.scandir(wt_path) as it:
        for entry in it:
            entry_path = Path(entry.path)
            if _is_link_or_junction(entry_path):
                unlink_pointer_sync(entry_path)


def has_remaining_pointers_sync(wt_path: Path) -> bool:
    if not os.path.lexists(wt_path) or _is_link_or_junction(wt_path):
        return _is_link_or_junction(wt_path)
    if not wt_path.is_dir():
        return False
    with os.scandir(wt_path) as it:
        return any(_is_link_or_junction(Path(entry.path)) for entry in it)


def _sweep_pointers_sync(wt_path: Path) -> bool:
    if wt_path.is_dir() and not _is_link_or_junction(wt_path):
        with os.scandir(wt_path) as it:
            for entry in it:
                entry_path = Path(entry.path)
                if _is_link_or_junction(entry_path):
                    unlink_pointer_sync(entry_path)
    return has_remaining_pointers_sync(wt_path)


async def sweep_worktree_pointers(wt_path: Path) -> None:
    if await asyncio.to_thread(_sweep_pointers_sync, wt_path):
        msg = f"Worktree '{wt_path}' still has grafted pointers"
        raise HarnessError(ErrorCode.CONFLICT, msg, HTTP_CONFLICT)


def _ungraft_sync(
    repo_root: Path, manifest_file: Path, worktree_path: Path, remove_manifest: bool
) -> None:
    has_manifest = os.path.lexists(manifest_file)
    manifest, valid = read_manifest_sync(manifest_file)
    known = valid and manifest.links_known
    links, copied = (
        (manifest.links, manifest.copied_files) if known else _fallback_grafted_sync(repo_root)
    )
    _clear_worktree_links_sync(worktree_path, links, copied, sweep_all=remove_manifest)
    if not has_manifest:
        return
    if remove_manifest:
        with suppress(OSError):
            os.unlink(manifest_file)
    elif valid:
        updated = EnvManifest(
            worktree_id=manifest_file.stem,
            base_commit=manifest.base_commit,
            branch_owned=manifest.branch_owned,
            teardown_oid=manifest.teardown_oid,
            links_known=manifest.links_known,
        )
        write_manifest_sync(manifest_file, updated)


def _unlink_if_exists_sync(path: Path) -> None:
    if os.path.lexists(path):
        os.unlink(path)


async def remove_env_manifest(repo_root: Path, worktree_id: str) -> None:
    await asyncio.to_thread(_unlink_if_exists_sync, manifest_path(repo_root, worktree_id))


async def ungraft_worktree_env(
    repo_root: Path, worktree_id: str, worktree_path: Path, remove_manifest: bool = False
) -> None:
    manifest_file = manifest_path(repo_root, worktree_id)
    for attempt in range(UNGRAFT_MAX_RETRIES):
        try:
            args = (repo_root, manifest_file, worktree_path, remove_manifest)
            await asyncio.to_thread(_ungraft_sync, *args)
            return
        except OSError:
            if attempt + 1 == UNGRAFT_MAX_RETRIES:
                raise
            await asyncio.sleep(0.05 * (attempt + 1))
