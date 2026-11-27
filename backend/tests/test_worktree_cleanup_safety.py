from __future__ import annotations

import asyncio
from pathlib import Path

import pytest
from tests.worktree_fixtures import init_repo, link_dir

from core.git_ops import run_git
from core.worktree import WorktreeManager
from models.errors import HTTP_CONFLICT, HarnessError


@pytest.mark.parametrize("action", ["create", "remove"])
async def test_offline_locked_registration_keeps_ref(tmp_path: Path, action: str) -> None:
    await init_repo(tmp_path)
    manager = WorktreeManager(tmp_path)
    wt = await manager.create_worktree("offline")
    path = Path(wt.worktree_path)
    await run_git(tmp_path, ("worktree", "lock", str(path)))
    await asyncio.to_thread(path.rename, tmp_path / "offline-volume")
    with pytest.raises(HarnessError) as exc:
        if action == "create":
            await manager.create_worktree("offline")
        else:
            await manager.remove_worktree("offline")
    assert exc.value.status_code == HTTP_CONFLICT
    _, oid, _ = await run_git(tmp_path, ("rev-parse", "refs/heads/harness/offline"))
    assert oid.strip() == wt.base_commit
    _, listing, _ = await run_git(tmp_path, ("worktree", "list", "--porcelain"))
    assert "locked" in listing


@pytest.mark.parametrize("locked", [True, False])
async def test_user_junction_and_target_survive_refused_removal(
    tmp_path: Path, locked: bool
) -> None:
    repo = tmp_path / "repo"
    await init_repo(repo)
    manager = WorktreeManager(repo)
    path = Path((await manager.create_worktree("linked")).worktree_path)
    target = tmp_path / "user-dir"
    await asyncio.to_thread(target.mkdir)
    sentinel = target / "keep.txt"
    await asyncio.to_thread(sentinel.write_bytes, b"untouched")
    await link_dir(path / "user-link", target)
    if locked:
        await run_git(repo, ("worktree", "lock", str(path)))
    with pytest.raises(HarnessError) as exc:
        await manager.remove_worktree("linked")
    assert exc.value.status_code == HTTP_CONFLICT
    assert await asyncio.to_thread((path / "user-link").samefile, target)
    assert await asyncio.to_thread(sentinel.read_bytes) == b"untouched"
