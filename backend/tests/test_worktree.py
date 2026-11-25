from __future__ import annotations

from pathlib import Path

import pytest

from core.git_ops import create_snapshot_commit, resolve_dependency_base, run_git
from core.worktree import WorktreeManager
from models.errors import HTTP_CONFLICT, HarnessError


def _seed_repo_files(repo: Path) -> None:
    (repo / "app.py").write_text("VALUE = 1\n", encoding="utf-8")
    (repo / ".env.example").write_text("API_KEY=placeholder\n", encoding="utf-8")
    (repo / ".gitignore").write_text("node_modules/\n.env\n", encoding="utf-8")


def _seed_local_env_and_deps(repo: Path) -> Path:
    (repo / ".env").write_text("API_KEY=super-secret\n", encoding="utf-8")
    pkg_file = repo / "node_modules" / "demo-pkg" / "index.js"
    pkg_file.parent.mkdir(parents=True, exist_ok=True)
    pkg_file.write_text("module.exports = 42;\n", encoding="utf-8")
    return pkg_file


def _write_text(path: Path, content: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content, encoding="utf-8")


def _read_text(path: Path) -> str:
    return path.read_text(encoding="utf-8")


def _path_exists(path: Path) -> bool:
    return path.exists()


async def _init_git_repo(repo: Path) -> WorktreeManager:
    await run_git(repo, ("init", "-b", "main"))
    await run_git(repo, ("config", "user.name", "Test User"))
    await run_git(repo, ("config", "user.email", "test@example.com"))
    _seed_repo_files(repo)
    await run_git(repo, ("add", "-A"))
    await run_git(repo, ("commit", "-m", "initial commit"))
    return WorktreeManager(repo)


async def test_worktree_grafting_diff_isolation_and_safe_junction_teardown(
    tmp_path: Path,
) -> None:
    mgr = await _init_git_repo(tmp_path)
    pkg_file = _seed_local_env_and_deps(tmp_path)

    info = await mgr.inspect_repo(recent_workspaces=(str(tmp_path),))
    assert info.is_git_repo is True
    assert info.branch == "main"

    wt = await mgr.create_worktree("agent-1")
    wt_dir = Path(wt.worktree_path)
    assert "node_modules" in wt.grafted_paths
    assert ".env" in wt.grafted_paths
    assert ".env.example" not in wt.grafted_paths
    assert _read_text(wt_dir / ".env") == "API_KEY=super-secret\n"
    assert _read_text(wt_dir / "node_modules" / "demo-pkg" / "index.js") == "module.exports = 42;\n"

    # 修改跟踪文件并新增未跟踪文件，验证 Diff 不泄漏 .env 与 node_modules
    _write_text(wt_dir / "app.py", "VALUE = 2\n")
    _write_text(wt_dir / "feature.py", "def run() -> int:\n    return 2\n")
    diff_resp = await mgr.get_diff("agent-1")
    diff_paths = {f.path for f in diff_resp.files}
    assert diff_paths == {"app.py", "feature.py"}
    assert "super-secret" not in diff_resp.diff

    # 保护检查：被未完成子任务依赖时拒绝提前删除
    with pytest.raises(HarnessError) as conflict_err:
        await mgr.remove_worktree("agent-1", protected_ids=frozenset({"agent-1"}))
    assert conflict_err.value.status_code == HTTP_CONFLICT

    # 清理隔离区后，主仓库 node_modules 依赖文件必须完好无损
    await mgr.remove_worktree("agent-1")
    assert not _path_exists(wt_dir)
    assert _path_exists(pkg_file)
    assert _read_text(pkg_file) == "module.exports = 42;\n"


async def test_parent_branch_relay_merge_and_conflict_abort(tmp_path: Path) -> None:
    mgr = await _init_git_repo(tmp_path)
    _seed_local_env_and_deps(tmp_path)

    parent_wt = await mgr.create_worktree("task-parent")
    parent_dir = Path(parent_wt.worktree_path)
    _write_text(parent_dir / "shared.py", "BASE = 10\n")
    parent_sha = await create_snapshot_commit(
        parent_dir, "feat: parent work", parent_wt.grafted_paths
    )

    relay_ref = await resolve_dependency_base(tmp_path, ("task-parent",))
    assert relay_ref == "harness/task-parent"

    child_wt = await mgr.create_worktree("task-child", base_ref=relay_ref)
    assert child_wt.base_commit == parent_sha
    child_dir = Path(child_wt.worktree_path)
    assert _read_text(child_dir / "shared.py") == "BASE = 10\n"
    _write_text(child_dir / "child_only.py", "CHILD = 20\n")

    # 子任务 Diff 仅包含自身新增的 child_only.py，不重复混入父任务改动
    child_diff = await mgr.get_diff("task-child")
    assert [f.path for f in child_diff.files] == ["child_only.py"]

    # 两个未合并父分支同时存在时，多分支依赖校验返 409 暂缓抢单
    other_wt = await mgr.create_worktree("task-other")
    _write_text(Path(other_wt.worktree_path) / "app.py", "VALUE = 999\n")
    await create_snapshot_commit(
        Path(other_wt.worktree_path), "feat: conflicting edit", other_wt.grafted_paths
    )
    with pytest.raises(HarnessError) as multi_err:
        await resolve_dependency_base(tmp_path, ("task-child", "task-other"))
    assert multi_err.value.status_code == HTTP_CONFLICT

    # 合并子任务分支（连带包含父提交），确保 .env 未被提交进主分支
    merge_res = await mgr.merge_worktree("task-child")
    assert merge_res.merged is True
    assert _read_text(tmp_path / "child_only.py") == "CHILD = 20\n"
    _, tracked_files, _ = await run_git(tmp_path, ("ls-files",))
    assert ".env" not in tracked_files.splitlines()

    # 制造主分支与 task-other 的同文件冲突，验证自动 merge --abort 并返 409
    _write_text(tmp_path / "app.py", "VALUE = 500\n")
    await run_git(tmp_path, ("add", "app.py"))
    await run_git(tmp_path, ("commit", "-m", "main edit app.py"))
    with pytest.raises(HarnessError) as merge_conflict:
        await mgr.merge_worktree("task-other")
    assert merge_conflict.value.status_code == HTTP_CONFLICT
    _, status_out, _ = await run_git(tmp_path, ("status", "--porcelain"))
    assert status_out.strip() == ""

    await mgr.remove_worktree("task-child")
    await mgr.remove_worktree("task-parent")
    await mgr.remove_worktree("task-other")
