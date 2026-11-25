"""Git Worktree 隔离舱依赖与环境变量秒级嫁接及安全指针拆解纯函数。"""

from __future__ import annotations

import asyncio
import json
import os
import shutil
from contextlib import suppress
from pathlib import Path

from pydantic import BaseModel, ConfigDict

from models.errors import ErrorCode, HarnessError

PUBLIC_ENV_SUFFIXES = (".example", ".sample", ".template", ".dist")


class _EnvManifest(BaseModel):
    model_config = ConfigDict(frozen=True)

    worktree_id: str = ""
    base_commit: str = ""
    links: tuple[str, ...] = ()
    copied_files: tuple[str, ...] = ()


def _manifest_path(repo_root: Path, worktree_id: str) -> Path:
    return repo_root / ".harness" / "env-links" / f"{worktree_id}.json"


def _is_link_or_junction(path: Path) -> bool:
    return os.path.islink(path) or os.path.isjunction(path)


def _unlink_pointer_sync(path: Path) -> None:
    # Windows 目录符号链接与 Junction 均必须通过 os.rmdir 拆解指针，防止递归误删源目录
    if os.path.islink(path):
        if os.name == "nt" and os.path.isdir(path):
            os.rmdir(path)
        else:
            os.unlink(path)
    elif os.path.isjunction(path):
        os.rmdir(path)


def _copy_local_env_files_sync(repo_root: Path, worktree_path: Path) -> list[str]:
    copied: list[str] = []
    with os.scandir(repo_root) as it:
        for entry in it:
            if not (entry.name == ".env" or entry.name.startswith(".env.")):
                continue
            if entry.name.lower().endswith(PUBLIC_ENV_SUFFIXES):
                continue
            if not entry.is_file(follow_symlinks=False):
                continue
            dst = worktree_path / entry.name
            if dst.exists() or _is_link_or_junction(dst):
                continue
            shutil.copy2(entry.path, dst)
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
    manifest_file.write_text(json.dumps(payload, indent=2), encoding="utf-8")


def _read_manifest_sync(manifest_file: Path) -> _EnvManifest:
    if not manifest_file.is_file():
        return _EnvManifest()
    try:
        return _EnvManifest.model_validate_json(manifest_file.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return _EnvManifest()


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
        _, stderr = await proc.communicate()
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


def _load_manifest_sync(manifest_file: Path) -> tuple[str | None, frozenset[str]]:
    manifest = _read_manifest_sync(manifest_file)
    base_commit = manifest.base_commit or None
    return base_commit, frozenset([*manifest.links, *manifest.copied_files])


async def load_env_manifest(repo_root: Path, worktree_id: str) -> tuple[str | None, frozenset[str]]:
    return await asyncio.to_thread(_load_manifest_sync, _manifest_path(repo_root, worktree_id))


def _clear_worktree_links_sync(
    worktree_path: Path, links: tuple[str, ...], copied: tuple[str, ...]
) -> None:
    for rel in links:
        _unlink_pointer_sync(worktree_path / rel)
    for rel in copied:
        target = worktree_path / rel
        if os.path.islink(target) or target.is_file():
            os.unlink(target)
    if not worktree_path.is_dir():
        return
    with os.scandir(worktree_path) as it:
        for entry in it:
            entry_path = Path(entry.path)
            if _is_link_or_junction(entry_path):
                _unlink_pointer_sync(entry_path)


def _ungraft_sync(manifest_file: Path, worktree_path: Path, remove_manifest: bool) -> None:
    has_manifest = manifest_file.is_file()
    manifest = _read_manifest_sync(manifest_file)
    _clear_worktree_links_sync(worktree_path, manifest.links, manifest.copied_files)
    if not has_manifest:
        return
    if remove_manifest:
        with suppress(OSError):
            os.unlink(manifest_file)
    else:
        _write_manifest_sync(manifest_file, manifest_file.stem, manifest.base_commit, [], [])


async def ungraft_worktree_env(
    repo_root: Path, worktree_id: str, worktree_path: Path, remove_manifest: bool = False
) -> None:
    manifest_file = _manifest_path(repo_root, worktree_id)
    await asyncio.to_thread(_ungraft_sync, manifest_file, worktree_path, remove_manifest)
