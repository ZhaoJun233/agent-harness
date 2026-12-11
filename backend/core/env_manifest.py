"""Worktree 环境嫁接清单（.harness/env-links/*.json）原子读写纯函数。"""

from __future__ import annotations

import asyncio
import os
import re
import sys
from pathlib import Path

from pydantic import BaseModel, ConfigDict

from core.fs_browser import is_sensitive_filename

PUBLIC_ENV_SUFFIXES = (".example", ".sample", ".template", ".dist")
COMMIT_SHA_RE = re.compile(r"^[0-9a-f]{40}$")
UNSAFE_REL_CHARS = frozenset({"*", "?", "[", "]", ":", "\r", "\n", "\x00"})


class EnvManifest(BaseModel):
    model_config = ConfigDict(frozen=True)

    worktree_id: str = ""
    base_commit: str = ""
    links: tuple[str, ...] = ()
    copied_files: tuple[str, ...] = ()
    branch_owned: bool = False
    teardown_oid: str = ""
    links_known: bool = True


def is_private_env_name(name: str) -> bool:
    lower = name.lower()
    is_env = lower in {".env", ".envrc"} or lower.startswith((".env.", ".envrc."))
    return is_env and not lower.endswith(PUBLIC_ENV_SUFFIXES)


def is_private_env_path(rel_path: str) -> bool:
    return any(is_private_env_name(part) for part in rel_path.replace("\\", "/").split("/") if part)


def is_private_git_path(rel_path: str) -> bool:
    for part in rel_path.replace("\\", "/").lower().split("/"):
        if part.startswith((".env.", ".envrc.")) and part.endswith(PUBLIC_ENV_SUFFIXES):
            continue
        if is_sensitive_filename(part):
            return True
    return False


def is_valid_commit_sha(value: str) -> bool:
    return bool(COMMIT_SHA_RE.fullmatch(value))


def manifest_path(repo_root: Path, worktree_id: str) -> Path:
    return repo_root / ".harness" / "env-links" / f"{worktree_id}.json"


def is_safe_rel_entry(rel: str) -> bool:
    return (
        bool(rel)
        and rel not in {".", ".."}
        and "/" not in rel
        and "\\" not in rel
        and not any(ch in rel for ch in UNSAFE_REL_CHARS)
        and Path(rel).name == rel
    )


def write_manifest_sync(manifest_file: Path, manifest: EnvManifest) -> None:
    manifest_file.parent.mkdir(parents=True, exist_ok=True)
    tmp_file = manifest_file.with_suffix(".json.tmp")
    tmp_file.write_text(manifest.model_dump_json(indent=2), encoding="utf-8")
    os.replace(tmp_file, manifest_file)


def read_manifest_sync(manifest_file: Path) -> tuple[EnvManifest, bool]:
    if not manifest_file.is_file():
        return EnvManifest(), False
    try:
        return EnvManifest.model_validate_json(manifest_file.read_text(encoding="utf-8")), True
    except (OSError, ValueError):
        return EnvManifest(), False


def _path_key(rel: str) -> str:
    cleaned = rel.strip().replace("\\", "/").strip("/")
    return cleaned.casefold() if (os.name == "nt" or sys.platform == "darwin") else cleaned


def _is_fallback_grafted_key(target_key: str) -> bool:
    nm_key = _path_key("node_modules")
    if target_key == nm_key or target_key.startswith(f"{nm_key}/"):
        return True
    first_part = target_key.split("/", 1)[0]
    return "/" not in target_key and is_private_env_name(first_part)


def is_grafted_path_sync(repo_root: Path, worktree_id: str | None, normalized: str) -> bool:
    if not worktree_id or not normalized:
        return False
    target_key = _path_key(normalized)
    manifest, valid = read_manifest_sync(manifest_path(repo_root.resolve(), worktree_id))
    if not valid or not manifest.links_known:
        return _is_fallback_grafted_key(target_key)
    for entry in (*manifest.links, *manifest.copied_files):
        entry_key = _path_key(entry)
        if entry_key and (target_key == entry_key or target_key.startswith(f"{entry_key}/")):
            return True
    return False


async def has_owned_branch_manifest(repo_root: Path, worktree_id: str) -> bool:
    manifest, valid = await asyncio.to_thread(
        read_manifest_sync, manifest_path(repo_root, worktree_id)
    )
    return valid and manifest.branch_owned


def _record_teardown_oid_sync(manifest_file: Path, worktree_id: str, oid: str) -> None:
    existing, valid = read_manifest_sync(manifest_file)
    updated = EnvManifest(
        worktree_id=worktree_id,
        base_commit=existing.base_commit if valid else "",
        links=existing.links if valid else (),
        copied_files=existing.copied_files if valid else (),
        branch_owned=existing.branch_owned if valid else False,
        teardown_oid=oid,
        links_known=existing.links_known if valid else False,
    )
    write_manifest_sync(manifest_file, updated)


async def record_teardown_oid(repo_root: Path, worktree_id: str, oid: str) -> None:
    await asyncio.to_thread(
        _record_teardown_oid_sync, manifest_path(repo_root, worktree_id), worktree_id, oid
    )


def _read_teardown_oid_sync(manifest_file: Path) -> tuple[bool, str]:
    exists = os.path.lexists(manifest_file)
    if not exists:
        return False, ""
    manifest, valid = read_manifest_sync(manifest_file)
    return True, (manifest.teardown_oid if valid else "")


async def read_teardown_oid(repo_root: Path, worktree_id: str) -> tuple[bool, str]:
    return await asyncio.to_thread(_read_teardown_oid_sync, manifest_path(repo_root, worktree_id))
