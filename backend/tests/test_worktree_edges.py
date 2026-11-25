from __future__ import annotations

import asyncio
import os
import stat
from pathlib import Path

import pytest

from core.git_ops import create_snapshot_commit, resolve_dependency_base, run_git
from core.worktree import WorktreeManager
from models.errors import HTTP_CONFLICT, ErrorCode, HarnessError


def _write_text(path: Path, content: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content, encoding="utf-8")


def _read_text(path: Path) -> str:
    return path.read_text(encoding="utf-8")


def _path_exists(path: Path) -> bool:
    return path.exists()


def _make_dir(path: Path) -> Path:
    path.mkdir(parents=True, exist_ok=True)
    return path


def _resolve_path(path: Path) -> Path:
    return path.resolve()


def _set_readonly(path: Path) -> None:
    os.chmod(path, stat.S_IREAD)


def _seed_repo(repo: Path) -> Path:
    _write_text(repo / "app.py", "VALUE = 1\n")
    _write_text(repo / ".gitignore", "node_modules/\n.env\n")
    _write_text(repo / ".env", "SECRET=top-secret\n")
    pkg = repo / "node_modules" / "demo-pkg" / "index.js"
    _write_text(pkg, "module.exports = 7;\n")
    return pkg


async def _init_repo(repo: Path) -> tuple[WorktreeManager, Path]:
    await run_git(repo, ("init", "-b", "main"))
    await run_git(repo, ("config", "user.name", "Harness Tester"))
    await run_git(repo, ("config", "user.email", "tester@example.com"))
    pkg = _seed_repo(repo)
    await run_git(repo, ("add", "app.py", ".gitignore"))
    await run_git(repo, ("commit", "-m", "init"))
    return WorktreeManager(repo), pkg


async def test_multi_parent_topology_blocks_stale_branch_and_allows_linear_chain(
    tmp_path: Path,
) -> None:
    mgr, _ = await _init_repo(tmp_path)

    wt_a = await mgr.create_worktree("wt-a")
    _write_text(Path(wt_a.worktree_path) / "a.py", "A = 1\n")
    await create_snapshot_commit(Path(wt_a.worktree_path), "feat: a", wt_a.grafted_paths)

    wt_b = await mgr.create_worktree("wt-b", base_ref="harness/wt-a")
    _write_text(Path(wt_b.worktree_path) / "b.py", "B = 2\n")
    await create_snapshot_commit(Path(wt_b.worktree_path), "feat: b", wt_b.grafted_paths)

    assert await resolve_dependency_base(tmp_path, ("wt-a", "wt-b")) == "harness/wt-b"

    wt_x = await mgr.create_worktree("wt-x")
    wt_x_dir = Path(wt_x.worktree_path)
    _write_text(wt_x_dir / "x.py", "X = 9\n")
    merged_x = await mgr.merge_worktree("wt-x")
    assert merged_x.merged is True
    assert _path_exists(wt_x_dir / ".env")
    assert _path_exists(wt_x_dir / "node_modules" / "demo-pkg" / "index.js")

    assert await resolve_dependency_base(tmp_path, ("wt-a",)) == "harness/wt-a"

    with pytest.raises(HarnessError) as kept_branch_err:
        await resolve_dependency_base(tmp_path, ("wt-x", "wt-a"))
    assert kept_branch_err.value.status_code == HTTP_CONFLICT

    await mgr.remove_worktree("wt-x")
    for merged_ref in ("wt-x", None):
        with pytest.raises(HarnessError) as cleaned_branch_err:
            await resolve_dependency_base(tmp_path, (merged_ref, "wt-a"))
        assert cleaned_branch_err.value.status_code == HTTP_CONFLICT


async def test_merge_worktree_guards_dirty_repo_merge_head_and_noop_regraft(
    tmp_path: Path,
) -> None:
    mgr, _ = await _init_repo(tmp_path)
    wt = await mgr.create_worktree("wt-noop")
    wt_dir = Path(wt.worktree_path)

    noop_res = await mgr.merge_worktree("wt-noop")
    assert noop_res.merged is False
    assert _path_exists(wt_dir / ".env")
    assert _path_exists(wt_dir / "node_modules" / "demo-pkg" / "index.js")

    _write_text(wt_dir / "feature.py", "FEATURE = True\n")
    _write_text(tmp_path / "app.py", "VALUE = 2\n")
    with pytest.raises(HarnessError) as dirty_err:
        await mgr.merge_worktree("wt-noop")
    assert dirty_err.value.status_code == HTTP_CONFLICT
    assert _path_exists(wt_dir / ".env")
    await run_git(tmp_path, ("checkout", "--", "app.py"))

    _, head_sha, _ = await run_git(tmp_path, ("rev-parse", "HEAD"))
    merge_head_file = tmp_path / ".git" / "MERGE_HEAD"
    _write_text(merge_head_file, head_sha)
    with pytest.raises(HarnessError) as mh_err:
        await mgr.merge_worktree("wt-noop")
    assert mh_err.value.status_code == HTTP_CONFLICT
    assert _path_exists(merge_head_file)


async def test_corrupt_manifest_unignored_env_safety_and_readonly_env(
    tmp_path: Path,
) -> None:
    mgr, pkg_file = await _init_repo(tmp_path)
    _write_text(tmp_path / ".env.sample", "PUBLIC_SAMPLE=1\n")
    _write_text(tmp_path / ".env.local", "UNIGNORED_SECRET=hunter2\n")
    _set_readonly(tmp_path / ".env")

    wt = await mgr.create_worktree("wt-bad")
    wt_dir = Path(wt.worktree_path)
    assert ".env.sample" not in wt.grafted_paths
    assert ".env.local" in wt.grafted_paths
    exclude_content = _read_text(tmp_path / ".git" / "info" / "exclude")
    assert ".env.sample" not in exclude_content

    manifest_file = tmp_path / ".harness" / "env-links" / "wt-bad.json"
    _write_text(manifest_file, "{corrupt-truncated-json")
    _write_text(wt_dir / "clean.py", "OK = 1\n")

    diff_resp = await mgr.get_diff("wt-bad")
    assert [f.path for f in diff_resp.files] == ["clean.py"]
    assert "hunter2" not in diff_resp.diff

    merge_res = await mgr.merge_worktree("wt-bad")
    assert merge_res.merged is True
    _, tracked_files, _ = await run_git(tmp_path, ("ls-files",))
    assert ".env.local" not in tracked_files.splitlines()

    await mgr.remove_worktree("wt-bad")
    assert not _path_exists(wt_dir)
    assert not _path_exists(manifest_file)
    assert _read_text(pkg_file) == "module.exports = 7;\n"


async def test_concurrent_create_anti_matryoshka_newline_id_and_diff_literal(
    tmp_path: Path,
) -> None:
    repo_dir = _make_dir(tmp_path / "repo")
    mgr, _ = await _init_repo(repo_dir)

    with pytest.raises(HarnessError) as nl_err:
        await mgr.create_worktree("slot-1\n")
    assert nl_err.value.code == ErrorCode.VALIDATION_ERROR

    created = await asyncio.gather(*(mgr.create_worktree(f"slot-{idx}") for idx in range(1, 5)))
    assert len(created) == 4

    expected_main = str(_resolve_path(repo_dir))
    for candidate_path in (
        _make_dir(repo_dir / "packages" / "ui"),
        Path(created[0].worktree_path),
    ):
        nested_mgr = WorktreeManager(candidate_path)
        nested_info = await nested_mgr.inspect_repo()
        assert nested_info.repo_root == expected_main

    wt1_dir = Path(created[0].worktree_path)
    _write_text(wt1_dir / "app.py", 'HEADER = "diff --git a/fake.py b/fake.py"\n')
    diff_out = await mgr.get_diff("slot-1")
    assert [item.path for item in diff_out.files] == ["app.py"]

    unborn_dir = _make_dir(tmp_path / "unborn")
    await run_git(unborn_dir, ("init", "-b", "main"))
    unborn_mgr = WorktreeManager(unborn_dir)
    unborn_info = await unborn_mgr.inspect_repo()
    assert unborn_info.is_git_repo is True
    assert unborn_info.head_commit is None
    with pytest.raises(HarnessError) as unborn_err:
        await unborn_mgr.create_worktree("slot-x")
    assert unborn_err.value.code == ErrorCode.VALIDATION_ERROR
