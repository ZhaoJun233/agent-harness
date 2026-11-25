"""Git Worktree 隔离舱依赖与环境变量秒级嫁接及安全指针拆解纯函数。"""

from __future__ import annotations

import asyncio
import json
import os
import shutil
import stat
from contextlib import suppress
from pathlib import Path

from pydantic import BaseModel, ConfigDict

from models.errors import ErrorCode, HarnessError

PUBLIC_ENV_SUFFIXES = (".example", ".sample", ".template", ".dist")
UNGRAFT_MAX_RETRIES = 4


class _EnvManifest(BaseModel):
    model_config = ConfigDict(frozen=True)

    worktree_id: str = ""
    base_commit: str = ""
    links: tuple[str, ...] = ()
    copied_files: tuple[str, ...] = ()


def is_private_env_name(name: str) -> bool:
    if not (name == ".env" or name.startswith(".env.")):
        return False
    return not name.lower().endswith(PUBLIC_ENV_SUFFIXES)


def _manifest_path(repo_root: Path, worktree_id: str) -> Path:
    return repo_root / ".harness" / "env-links" / f"{worktree_id}.json"


def _is_link_or_junction(path: Path) -> bool:
    return os.path.islink(path) or os.path.isjunction(path)


def unlink_pointer_sync(path: str | Path) -> bool:
    # Windows 目录符号链接与 Junction 均必须通过 os.rmdir 拆解指针；悬空目录软链回退 rmdir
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


def _write_manifest_sync(
    manifest_file: Path,
    worktree_id: str,
    base_commit: str,
    links: list[str],
    copied_files: list[str],
) -> None:
    manifest_file.parent.mkdir(parents=True, exist_ok=True)
    payload = {
        "worktree_id": worktree_id,
        "base_commit": base_commit,
        "links": links,
        "copied_files": copied_files,
    }
    tmp_file = manifest_file.with_suffix(".json.tmp")
    tmp_file.write_text(json.dumps(payload, indent=2), encoding="utf-8")
    os.replace(tmp_file, manifest_file)


def _read_manifest_sync(manifest_file: Path) -> tuple[_EnvManifest, bool]:
    if not manifest_file.is_file():
        return _EnvManifest(), False
    try:
        return _EnvManifest.model_validate_json(manifest_file.read_text(encoding="utf-8")), True
    except (OSError, ValueError):
        return _EnvManifest(), False


def _fallback_grafted_sync(repo_root: Path) -> tuple[tuple[str, ...], tuple[str, ...]]:
    links = ("node_modules",) if (repo_root / "node_modules").is_dir() else ()
    if not repo_root.is_dir():
        return links, ()
    with os.scandir(repo_root) as it:
        envs = sorted(
            e.name for e in it if is_private_env_name(e.name) and e.is_file(follow_symlinks=False)
        )
    return links, tuple(envs)


async def _link_node_modules(repo_root: Path, worktree_path: Path) -> bool:
    src = repo_root / "node_modules"
    dst = worktree_path / "node_modules"
    needs_link = await asyncio.to_thread(
        lambda: src.is_dir() and not dst.exists() and not _is_link_or_junction(dst)
    )
    if not needs_link:
        return False
    resolved_src = await asyncio.to_thread(src.resolve)
    if os.name == "nt":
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
    else:
        await asyncio.to_thread(os.symlink, str(resolved_src), str(dst), True)
    return True


async def graft_worktree_env(
    repo_root: Path, worktree_id: str, worktree_path: Path, base_commit: str
) -> tuple[str, ...]:
    links: list[str] = []
    if await _link_node_modules(repo_root, worktree_path):
        links.append("node_modules")
    copied_files = await asyncio.to_thread(_copy_local_env_files_sync, repo_root, worktree_path)
    manifest_file = _manifest_path(repo_root, worktree_id)
    await asyncio.to_thread(
        _write_manifest_sync, manifest_file, worktree_id, base_commit, links, copied_files
    )
    return tuple([*links, *copied_files])


def _is_safe_rel_entry(rel: str) -> bool:
    return (
        bool(rel)
        and rel not in {".", ".."}
        and "/" not in rel
        and "\\" not in rel
        and Path(rel).name == rel
    )


def _load_manifest_sync(repo_root: Path, worktree_id: str) -> tuple[str | None, frozenset[str]]:
    manifest, valid = _read_manifest_sync(_manifest_path(repo_root, worktree_id))
    if valid:
        safe_links = [item for item in manifest.links if _is_safe_rel_entry(item)]
        safe_copied = [item for item in manifest.copied_files if _is_safe_rel_entry(item)]
        return manifest.base_commit or None, frozenset([*safe_links, *safe_copied])
    fb_links, fb_copied = _fallback_grafted_sync(repo_root)
    return None, frozenset([*fb_links, *fb_copied])


async def load_env_manifest(repo_root: Path, worktree_id: str) -> tuple[str | None, frozenset[str]]:
    return await asyncio.to_thread(_load_manifest_sync, repo_root, worktree_id)


def _remove_copied_file_sync(target: Path) -> None:
    if unlink_pointer_sync(target):
        return
    if target.is_file():
        with suppress(OSError):
            os.chmod(target, stat.S_IWRITE)
        os.unlink(target)


def _clear_worktree_links_sync(
    worktree_path: Path, links: tuple[str, ...], copied: tuple[str, ...]
) -> None:
    for rel in links:
        if _is_safe_rel_entry(rel):
            unlink_pointer_sync(worktree_path / rel)
    for rel in copied:
        if _is_safe_rel_entry(rel):
            _remove_copied_file_sync(worktree_path / rel)
    if not worktree_path.is_dir():
        return
    with os.scandir(worktree_path) as it:
        for entry in it:
            entry_path = Path(entry.path)
            if _is_link_or_junction(entry_path):
                unlink_pointer_sync(entry_path)


def _ungraft_sync(
    repo_root: Path, manifest_file: Path, worktree_path: Path, remove_manifest: bool
) -> None:
    has_manifest = os.path.lexists(manifest_file)
    manifest, valid = _read_manifest_sync(manifest_file)
    links, copied = (
        (manifest.links, manifest.copied_files) if valid else _fallback_grafted_sync(repo_root)
    )
    _clear_worktree_links_sync(worktree_path, links, copied)
    if not has_manifest:
        return
    if remove_manifest:
        with suppress(OSError):
            os.unlink(manifest_file)
    elif valid:
        _write_manifest_sync(manifest_file, manifest_file.stem, manifest.base_commit, [], [])


async def ungraft_worktree_env(
    repo_root: Path, worktree_id: str, worktree_path: Path, remove_manifest: bool = False
) -> None:
    manifest_file = _manifest_path(repo_root, worktree_id)
    for attempt in range(UNGRAFT_MAX_RETRIES):
        try:
            await asyncio.to_thread(
                _ungraft_sync, repo_root, manifest_file, worktree_path, remove_manifest
            )
            return
        except OSError:
            if attempt + 1 == UNGRAFT_MAX_RETRIES:
                raise
            await asyncio.sleep(0.05 * (attempt + 1))
