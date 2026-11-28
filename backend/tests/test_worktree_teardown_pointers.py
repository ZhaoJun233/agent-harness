from __future__ import annotations

import asyncio
import os
import shutil
from pathlib import Path

import pytest
from tests.worktree_fixtures import init_repo, link_dir

import core.worktree as wt_mod
from core.env_manifest import manifest_path
from core.git_ops import run_git
from core.worktree import WorktreeManager
from core.worktree_registration import GitRunner
from models.errors import HTTP_CONFLICT, HarnessError


def _make_dangling_sync(wt_path: Path) -> None:
    (wt_path / "gone").rmdir()


def _swap_dir_sync(wt_path: Path, backup_path: Path) -> None:
    wt_path.rename(backup_path)
    wt_path.mkdir()
    (wt_path / "keep.txt").write_bytes(b"replaced-user-data")


def _drop_external_sync(ext_dir: Path) -> None:
    ext_dir.mkdir(exist_ok=True)
    (ext_dir / "keep.txt").write_bytes(b"ext-secret")


async def _partial_remove_once(
    wt_path: Path,
    repo: Path,
    wt_id: str,
    real_git: GitRunner,
    locked_name: str = "zzz_locked.txt",
) -> tuple[int, str, str]:
    if os.name == "nt":
        handle = await asyncio.to_thread(open, wt_path / locked_name, "rb")
        try:
            return await real_git(repo, ("worktree", "remove", "--force", str(wt_path)), False)
        finally:
            await asyncio.to_thread(handle.close)
    git_dir = repo / ".git" / "worktrees" / wt_id
    await asyncio.to_thread(shutil.rmtree, git_dir)
    await asyncio.to_thread((wt_path / ".git").unlink)
    return 255, "", "Directory not empty"


async def test_internal_junction_after_target_nested_and_dangling_teardown_succeeds(
    tmp_path: Path,
) -> None:
    sentinel = tmp_path / "ext-sentinel.txt"
    await asyncio.to_thread(sentinel.write_bytes, b"untouched")
    repo = tmp_path / "repo"
    await init_repo(repo)
    manager = WorktreeManager(repo)

    wt = await manager.create_worktree("internal-j")
    wt_path = Path(wt.worktree_path)
    await asyncio.to_thread((wt_path / "sub").mkdir)
    await link_dir(wt_path / "sub-link", wt_path / "sub")
    await asyncio.to_thread((wt_path / "nested" / "a").mkdir, parents=True)
    await link_dir(wt_path / "nested" / "z-link", wt_path / "nested" / "a")
    await asyncio.to_thread((wt_path / "gone").mkdir)
    await link_dir(wt_path / "a-dangling", wt_path / "gone")
    await asyncio.to_thread(_make_dangling_sync, wt_path)
    await link_dir(wt_path / "self-loop", wt_path)

    assert await manager.remove_worktree("internal-j") is True
    assert not await asyncio.to_thread(os.path.lexists, wt_path)
    assert not await asyncio.to_thread(os.path.lexists, manifest_path(repo, "internal-j"))
    ref = "refs/heads/harness/internal-j"
    code, _, _ = await run_git(repo, ("rev-parse", "--verify", ref), False)
    assert code != 0
    assert await asyncio.to_thread(sentinel.read_bytes) == b"untouched"


async def test_symlink_loop_rejected_as_conflict_without_touching_graft(tmp_path: Path) -> None:
    repo = tmp_path / "repo"
    await init_repo(repo)
    nm_pkg = repo / "node_modules" / "pkg"
    await asyncio.to_thread(nm_pkg.mkdir, parents=True)
    await asyncio.to_thread((nm_pkg / "index.js").write_text, "1\n", encoding="utf-8")

    manager = WorktreeManager(repo)
    wt = await manager.create_worktree("sym-loop")
    wt_path = Path(wt.worktree_path)
    try:
        await asyncio.to_thread(os.symlink, str(wt_path / "loop_b"), str(wt_path / "loop_a"))
        await asyncio.to_thread(os.symlink, str(wt_path / "loop_a"), str(wt_path / "loop_b"))
    except OSError:
        pytest.skip("OS does not permit unprivileged symlink creation")

    with pytest.raises(HarnessError) as exc:
        await manager.remove_worktree("sym-loop")
    assert exc.value.status_code == HTTP_CONFLICT
    assert await asyncio.to_thread((wt_path / "node_modules").samefile, repo / "node_modules")


async def test_partial_git_remove_transient_lock_recovers_on_backoff(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    repo = tmp_path / "repo"
    await init_repo(repo)
    manager = WorktreeManager(repo)
    wt = await manager.create_worktree("partial-ok")
    wt_path = Path(wt.worktree_path)
    await asyncio.to_thread((wt_path / "zzz_locked.txt").write_text, "locked\n", encoding="utf-8")

    orig_git = wt_mod.run_git
    triggered = False

    async def _lock_once(
        cwd: Path, args: tuple[str, ...], check: bool = True
    ) -> tuple[int, str, str]:
        nonlocal triggered
        if args[:2] == ("worktree", "remove") and not triggered:
            triggered = True
            return await _partial_remove_once(wt_path, repo, "partial-ok", orig_git)
        return await orig_git(cwd, args, check=check)

    monkeypatch.setattr(wt_mod, "run_git", _lock_once)
    assert await manager.remove_worktree("partial-ok") is True
    assert triggered is True
    assert not await asyncio.to_thread(os.path.lexists, wt_path)
    assert not await asyncio.to_thread(os.path.lexists, manifest_path(repo, "partial-ok"))
    ref = "refs/heads/harness/partial-ok"
    code, _, _ = await run_git(repo, ("rev-parse", "--verify", ref), False)
    assert code != 0


@pytest.mark.parametrize("tamper", ["replace_dir", "drop_external", "advance_branch"])
async def test_partial_git_remove_rejects_replaced_dir_external_pointer_and_branch_advance(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, tamper: str
) -> None:
    repo = tmp_path / "repo"
    await init_repo(repo)
    manager = WorktreeManager(repo)
    wt = await manager.create_worktree("partial-guard")
    wt_path = Path(wt.worktree_path)
    await asyncio.to_thread((wt_path / "zzz_locked.txt").write_text, "locked\n", encoding="utf-8")

    orig_git = wt_mod.run_git
    ext_dir = tmp_path / "ext-target"
    backup_dir = tmp_path / "wt-backup"
    new_oid = ""
    triggered = False

    async def _lock_then_tamper(
        cwd: Path, args: tuple[str, ...], check: bool = True
    ) -> tuple[int, str, str]:
        nonlocal triggered, new_oid
        if args[:2] == ("worktree", "remove") and not triggered:
            triggered = True
            res = await _partial_remove_once(wt_path, repo, "partial-guard", orig_git)
            if tamper == "replace_dir":
                await asyncio.to_thread(_swap_dir_sync, wt_path, backup_dir)
            elif tamper == "drop_external":
                await asyncio.to_thread(_drop_external_sync, ext_dir)
                await link_dir(wt_path / "ext-link", ext_dir)
            else:
                await asyncio.to_thread((repo / "next.txt").write_text, "next\n", encoding="utf-8")
                await orig_git(repo, ("add", "next.txt"), True)
                await orig_git(repo, ("commit", "-m", "advance"), True)
                _, sha, _ = await orig_git(repo, ("rev-parse", "HEAD"), True)
                new_oid = sha.strip()
                ref = "refs/heads/harness/partial-guard"
                await orig_git(repo, ("update-ref", ref, new_oid), True)
            return res
        return await orig_git(cwd, args, check=check)

    monkeypatch.setattr(wt_mod, "run_git", _lock_then_tamper)
    with pytest.raises(HarnessError) as exc:
        await manager.remove_worktree("partial-guard")
    assert exc.value.status_code == HTTP_CONFLICT
    if tamper == "replace_dir":
        assert await asyncio.to_thread((wt_path / "keep.txt").read_bytes) == b"replaced-user-data"
    elif tamper == "drop_external":
        assert await asyncio.to_thread((ext_dir / "keep.txt").read_bytes) == b"ext-secret"
    else:
        _, cur_oid, _ = await run_git(repo, ("rev-parse", "refs/heads/harness/partial-guard"))
        assert cur_oid.strip() == new_oid


async def test_partial_git_remove_with_committed_external_symlink_recovers(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    ext_file = tmp_path / "ext.txt"
    ext_dir = tmp_path / "ext_dir"
    await asyncio.to_thread(ext_file.write_bytes, b"keep-ext")
    await asyncio.to_thread(ext_dir.mkdir)
    await asyncio.to_thread((ext_dir / "keep.txt").write_bytes, b"keep-dir")
    repo = tmp_path / "repo"
    await init_repo(repo)
    try:
        await asyncio.to_thread(os.symlink, str(ext_file), str(repo / "zzz_ext_file"))
        await asyncio.to_thread(os.symlink, str(ext_dir), str(repo / "zzz_ext_dir"), True)
    except OSError:
        pytest.skip("OS does not permit unprivileged symlink creation")
    await run_git(repo, ("config", "core.symlinks", "true"))
    await run_git(repo, ("-c", "core.symlinks=true", "add", "zzz_ext_file", "zzz_ext_dir"))
    await run_git(repo, ("commit", "-m", "add committed external symlinks"))

    manager = WorktreeManager(repo)
    wt = await manager.create_worktree("lock-ext")
    wt_path = Path(wt.worktree_path)
    await asyncio.to_thread((wt_path / "aaa_locked.txt").write_text, "hold\n", encoding="utf-8")

    orig_git = wt_mod.run_git
    triggered = False

    async def _lock_once(
        cwd: Path, args: tuple[str, ...], check: bool = True
    ) -> tuple[int, str, str]:
        nonlocal triggered
        if args[:2] == ("worktree", "remove") and not triggered:
            triggered = True
            return await _partial_remove_once(wt_path, repo, "lock-ext", orig_git, "aaa_locked.txt")
        return await orig_git(cwd, args, check=check)

    monkeypatch.setattr(wt_mod, "run_git", _lock_once)
    assert await manager.remove_worktree("lock-ext") is True
    assert triggered is True
    assert not await asyncio.to_thread(os.path.lexists, wt_path)
    assert not await asyncio.to_thread(os.path.lexists, manifest_path(repo, "lock-ext"))
    ref = "refs/heads/harness/lock-ext"
    code, _, _ = await run_git(repo, ("rev-parse", "--verify", ref), False)
    assert code != 0
    assert await asyncio.to_thread(ext_file.read_bytes) == b"keep-ext"
    assert await asyncio.to_thread((ext_dir / "keep.txt").read_bytes) == b"keep-dir"
