"""Worktree 环境嫁接清单（.harness/env-links/*.json）原子读写纯函数。"""

from __future__ import annotations

import asyncio
import os
from pathlib import Path

from pydantic import BaseModel, ConfigDict

PUBLIC_ENV_SUFFIXES = (".example", ".sample", ".template", ".dist")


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
    is_env = name == ".env" or name.startswith(".env.")
    return is_env and not name.lower().endswith(PUBLIC_ENV_SUFFIXES)


def manifest_path(repo_root: Path, worktree_id: str) -> Path:
    return repo_root / ".harness" / "env-links" / f"{worktree_id}.json"


def is_safe_rel_entry(rel: str) -> bool:
    return (
        bool(rel)
        and rel not in {".", ".."}
        and "/" not in rel
        and "\\" not in rel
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
