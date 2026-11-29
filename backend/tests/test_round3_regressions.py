from __future__ import annotations

import ast
import asyncio
from pathlib import Path

import pytest
from pydantic import TypeAdapter, ValidationError
from tests.test_architecture import is_mutable_expr
from tests.test_architecture_fe_rust import parse_tsconfig_doc, resolve_effective_opts

from core.git_ops import create_snapshot_commit, resolve_dependency_base, run_git
from core.worktree import WorktreeManager
from models.requests import CreateTaskRequest, PolicyCheckRequest
from models.schemas import OrchestratorConfig
from models.workspaces import OpenWorkspaceRequest
from models.ws import TerminalClientFrame


def _write_text(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")


def _mkdir(path: Path) -> Path:
    path.mkdir(parents=True, exist_ok=True)
    return path


def _write_bytes(path: Path, raw: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(raw)


def _read_bytes(path: Path) -> bytes:
    return path.read_bytes()


def _path_exists(path: Path) -> bool:
    return path.exists()


async def _init_repo(repo: Path) -> WorktreeManager:
    await run_git(repo, ("init", "-b", "main"))
    await run_git(repo, ("config", "user.name", "Tester"))
    await run_git(repo, ("config", "user.email", "tester@example.com"))
    _write_text(repo / ".gitignore", "node_modules/\n.env\n")
    _write_text(repo / "base.txt", "root\n")
    _write_text(repo / ".env", "API_SECRET=top-secret\n")
    _write_text(repo / "node_modules" / "pkg" / "index.js", "export const ok = 1;\n")
    await run_git(repo, ("add", ".gitignore", "base.txt"))
    await run_git(repo, ("commit", "-m", "init"))
    return WorktreeManager(repo)


async def test_branch_switch_and_detached_head_sync_on_snapshot_and_merge(tmp_path: Path) -> None:
    mgr = await _init_repo(tmp_path)
    wt_p = await mgr.create_worktree("task-parent")
    p_dir = Path(wt_p.worktree_path)
    await run_git(p_dir, ("checkout", "-b", "feat/agent-custom"))
    _write_text(p_dir / "from_custom_branch.py", "CUSTOM = 1\n")
    snap_sha = await create_snapshot_commit(p_dir, "snap custom", wt_p.grafted_paths)

    assert await resolve_dependency_base(tmp_path, ("task-parent",)) == "harness/task-parent"
    wt_child = await mgr.create_worktree("task-child", base_ref="harness/task-parent")
    assert wt_child.base_commit == snap_sha
    assert _path_exists(Path(wt_child.worktree_path) / "from_custom_branch.py")

    await run_git(p_dir, ("checkout", "--detach", "HEAD"))
    _write_text(p_dir / "from_detached.py", "DETACHED = 2\n")
    merge_res = await mgr.merge_worktree("task-parent")
    assert merge_res.merged is True
    assert _path_exists(tmp_path / "from_custom_branch.py")
    assert _path_exists(tmp_path / "from_detached.py")


async def test_worktree_rollback_and_cancellation_safety(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    mgr = await _init_repo(tmp_path)

    async def boom_exclude(repo_root: Path, extra: tuple[str, ...] = ()) -> None:
        del repo_root, extra
        raise RuntimeError("injected exclude failure")

    monkeypatch.setattr("core.worktree.ensure_harness_excluded", boom_exclude)
    with pytest.raises(RuntimeError, match="injected exclude failure"):
        await mgr.create_worktree("slot-retry")
    monkeypatch.undo()

    assert not _path_exists(tmp_path / ".harness" / "worktrees" / "slot-retry")
    assert _path_exists(tmp_path / "node_modules" / "pkg" / "index.js")
    wt = await mgr.create_worktree("slot-retry")
    assert wt.worktree_id == "slot-retry"

    missing_info = await WorktreeManager(tmp_path / "missing-dir").inspect_repo()
    assert missing_info.is_git_repo is False

    killed_calls = 0

    class _FakeProc:
        returncode: int | None = None

        async def communicate(self) -> tuple[bytes, bytes]:
            await asyncio.sleep(5)
            return b"", b""

        def kill(self) -> None:
            nonlocal killed_calls
            killed_calls += 1

        async def wait(self) -> int:
            return -9

    async def fake_spawn(*args: object, **kwargs: object) -> _FakeProc:
        del args, kwargs
        return _FakeProc()

    monkeypatch.setattr("core.git_ops.asyncio.create_subprocess_exec", fake_spawn)
    git_task = asyncio.create_task(run_git(tmp_path, ("status",), check=False))
    await asyncio.sleep(0.02)
    git_task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await git_task
    assert killed_calls == 1


async def test_staged_env_excluded_from_diff_and_corrupt_manifest_merge(tmp_path: Path) -> None:
    mgr = await _init_repo(tmp_path)
    wt = await mgr.create_worktree("wt-env")
    wt_dir = Path(wt.worktree_path)
    _write_text(wt_dir / ".env.production", "PROD_SECRET=leak\n")
    _write_text(wt_dir / ".env.example", "PUBLIC_VAR=demo\n")
    await run_git(wt_dir, ("add", "-f", ".env.production", ".env.example"))

    diff_resp = await mgr.get_diff("wt-env")
    assert [item.path for item in diff_resp.files] == [".env.example"]
    assert "PROD_SECRET" not in diff_resp.diff

    manifest_file = tmp_path / ".harness" / "env-links" / "wt-env.json"
    _write_text(manifest_file, "{corrupt")
    _write_text(wt_dir / "feature.py", "FEAT = 1\n")
    merge_res = await mgr.merge_worktree("wt-env")
    assert merge_res.merged is True
    assert _path_exists(wt_dir / ".env")
    _, tracked, _ = await run_git(tmp_path, ("ls-files",))
    assert ".env.production" not in tracked.splitlines()
    assert ".env" not in tracked.splitlines()


async def test_diff_stats_special_paths_hunk_lines_and_gbk_exclude(tmp_path: Path) -> None:
    repo = _mkdir(tmp_path / "main-repo")
    mgr = await _init_repo(repo)
    gbk_exclude = repo / ".git" / "info" / "exclude"
    gbk_header = "# 中文注释\n".encode("gbk")
    _write_bytes(gbk_exclude, gbk_header)

    await mgr.inspect_repo()
    exclude_bytes = _read_bytes(gbk_exclude)
    assert exclude_bytes.startswith(gbk_header)
    assert b"/.harness/" in exclude_bytes

    linked_ws = tmp_path / "linked-ws"
    await run_git(repo, ("worktree", "add", "-b", "linked", str(linked_ws)))
    linked_mgr = WorktreeManager(linked_ws)
    linked_wt = await linked_mgr.create_worktree("slot-linked")
    nested_info = await WorktreeManager(Path(linked_wt.worktree_path)).inspect_repo()
    assert Path(nested_info.repo_root) == linked_ws.resolve()

    seed_sql = repo / "dir b" / "sub" / "query.sql"
    _write_text(seed_sql, "-- old comment\n---\nkeep\n")
    await run_git(repo, ("add", "dir b/sub/query.sql"))
    await run_git(repo, ("commit", "-m", "seed sql"))

    wt = await mgr.create_worktree("wt-diff")
    wt_dir = Path(wt.worktree_path)
    _write_text(wt_dir / "dir b" / "sub" / "query.sql", "++counter;\nkeep\n")
    _write_text(wt_dir / "中文 file;name.txt", "line1\nline2\n")

    diff_resp = await mgr.get_diff("wt-diff")
    by_path = {stat.path: stat for stat in diff_resp.files}
    sql_stat = by_path["dir b/sub/query.sql"]
    assert sql_stat.additions == 1 and sql_stat.deletions == 2
    assert by_path["中文 file;name.txt"].additions == 2


def test_request_bounds_and_architecture_gate_hardening(tmp_path: Path) -> None:
    check_empty = PolicyCheckRequest(agent_id="agent-1", task_id="   ", command="ls", cwd="/repo")
    assert check_empty.task_id is None

    for bad_fn in (
        lambda: PolicyCheckRequest(agent_id="agent-1", task_id="../x", command="ls", cwd="/repo"),
        lambda: CreateTaskRequest(title="ok", prompt="go", depends_on=("../bad",)),
        lambda: OpenWorkspaceRequest(repo_root="   "),
        lambda: OrchestratorConfig(task_timeout_sec=1e100),
        lambda: OrchestratorConfig(verify_timeout_sec=float("inf")),
        lambda: TypeAdapter(TerminalClientFrame).validate_json(
            '{"type":"resize","cols":5000,"rows":24}'
        ),
    ):
        with pytest.raises(ValidationError):
            bad_fn()

    _write_text(
        tmp_path / "tsconfig.json",
        "{\n  // schema https://example.com\n"
        '  "compilerOptions": { "strict": true, "paths": { "@/*": ["./src/*"] } }\n}\n',
    )
    _write_text(
        tmp_path / "tsconfig.app.json",
        '{\n  "extends": "./tsconfig.json",\n'
        '  "compilerOptions": { "noUncheckedIndexedAccess": true }\n}\n',
    )
    assert parse_tsconfig_doc(tmp_path / "tsconfig.json").compilerOptions is not None
    eff = resolve_effective_opts(tmp_path / "tsconfig.app.json")
    assert eff.strict is True and eff.noUncheckedIndexedAccess is True

    singleton_stmt = ast.parse("bus = EventBus()").body[0]
    safe_router_stmt = ast.parse("router = APIRouter()").body[0]
    assert isinstance(singleton_stmt, ast.Assign) and is_mutable_expr(singleton_stmt.value)
    assert isinstance(safe_router_stmt, ast.Assign) and not is_mutable_expr(safe_router_stmt.value)
