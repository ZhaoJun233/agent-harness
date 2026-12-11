"""Worktree 提交历史与树级受保护路径 `(mode, blob_oid)` 精准对比纯协程。"""

from __future__ import annotations

from collections.abc import Awaitable, Callable, Sequence
from pathlib import Path, PurePosixPath

from core.env_manifest import is_private_git_path
from core.git_ops import ensure_harness_excluded, run_git
from core.open_workspaces_store import workspace_id_for_resolved
from models.schemas import WorkspaceInfo

GitRunner = Callable[[Path, Sequence[str], bool], Awaitable[tuple[int, str, str]]]

PROTECTED_TOP_DIRS = frozenset({".harness", ".lockbay", "node_modules"})
PROTECTED_PATH_PARTS = PROTECTED_TOP_DIRS | frozenset({".envrc"})
LS_TREE_FIELD_COUNT = 3


def is_protected_commit_path(rel_path: str, extra_protected: frozenset[str]) -> bool:
    cleaned = rel_path.replace("\\", "/").strip("/")
    if not cleaned:
        return False
    parts = PurePosixPath(cleaned).parts
    if not parts:
        return False
    if any(part.lower() in PROTECTED_PATH_PARTS for part in parts):
        return True
    extra_lower = frozenset(p.replace("\\", "/").strip("/").lower() for p in extra_protected if p)
    cleaned_low = cleaned.lower()
    if any(cleaned_low == item or cleaned_low.startswith(f"{item}/") for item in extra_lower):
        return True
    return is_private_git_path(cleaned)


def _parse_ls_tree_z(raw: str, extra_set: frozenset[str]) -> dict[str, tuple[str, str]]:
    entries: dict[str, tuple[str, str]] = {}
    for rec in raw.split("\0"):
        if not rec or "\t" not in rec:
            continue
        meta, _, path = rec.partition("\t")
        parts = meta.split()
        if len(parts) >= LS_TREE_FIELD_COUNT and is_protected_commit_path(path, extra_set):
            entries[path] = (parts[0], parts[2])
    return entries


def _parse_raw_z(raw: str, extra_set: frozenset[str]) -> list[tuple[str, str, str]]:
    tokens = raw.split("\0")
    records: list[tuple[str, str, str]] = []
    idx = 0
    while idx < len(tokens):
        meta = tokens[idx]
        idx += 1
        if not meta.startswith(":"):
            continue
        if idx >= len(tokens):
            break
        path = tokens[idx]
        idx += 1
        if not path or not is_protected_commit_path(path, extra_set):
            continue
        colons = len(meta) - len(meta.lstrip(":"))
        parts = meta.lstrip(":").split()
        if len(parts) < (2 * colons + 3):
            continue
        records.append((path, parts[colons], parts[-2]))
    return records


def _commit_ref(ref: str) -> str:
    cleaned = ref.strip()
    if not cleaned or cleaned.startswith("-"):
        raise ValueError(f"Invalid git ref: {ref!r}")
    return cleaned if cleaned.endswith("^{commit}") else f"{cleaned}^{{commit}}"


async def _collect_base_tree(
    repo_root: Path, base_ref: str, extra_set: frozenset[str]
) -> dict[str, tuple[str, str]]:
    code, out, _ = await run_git(
        repo_root, ("ls-tree", "-r", "-z", _commit_ref(base_ref), "--"), check=False
    )
    return _parse_ls_tree_z(out, extra_set) if code == 0 and out else {}


async def _raw_log_entries(
    repo_root: Path, rev_range: str, extra_set: frozenset[str]
) -> list[tuple[str, str, str]]:
    _, out, _ = await run_git(
        repo_root,
        (
            "log",
            "-c",
            "--raw",
            "--no-abbrev",
            "--no-renames",
            "--root",
            "--format=",
            "--diff-filter=ACMRT",
            "-z",
            rev_range,
            "--",
        ),
    )
    return _parse_raw_z(out, extra_set) if out else []


async def find_protected_paths_in_commits(
    repo_root: Path,
    base_ref: str,
    target_ref: str,
    extra_protected: Sequence[str] = (),
) -> tuple[str, ...]:
    b_ref = _commit_ref(base_ref)
    t_ref = _commit_ref(target_ref)
    extra_set = frozenset(p.replace("\\", "/").strip("/") for p in extra_protected if p)
    base_tree = await _collect_base_tree(repo_root, b_ref, extra_set)
    allowed: dict[str, set[tuple[str, str]]] = {path: {entry} for path, entry in base_tree.items()}
    for path, mode, oid in await _raw_log_entries(repo_root, f"{t_ref}..{b_ref}", extra_set):
        allowed.setdefault(path, set()).add((mode, oid))
    hits: set[str] = set()
    for path, mode, oid in await _raw_log_entries(repo_root, f"{b_ref}..{t_ref}", extra_set):
        if (mode, oid) not in allowed.get(path, set()):
            hits.add(path)
    diff_args = ("diff", "--raw", "--no-abbrev", "--no-renames", "--diff-filter=ACMRT", "-z")
    diff_code, diff_out, _ = await run_git(
        repo_root, (*diff_args, f"{b_ref}...{t_ref}", "--"), check=False
    )
    if diff_code != 0:
        _, diff_out, _ = await run_git(repo_root, (*diff_args, b_ref, t_ref, "--"), check=True)
    if diff_out:
        for path, mode, oid in _parse_raw_z(diff_out, extra_set):
            if base_tree.get(path) != (mode, oid):
                hits.add(path)
    return tuple(sorted(hits))


def non_git_workspace_info(repo_root: Path, recent_workspaces: Sequence[str]) -> WorkspaceInfo:
    return WorkspaceInfo(
        workspace_id=workspace_id_for_resolved(repo_root),
        repo_root=str(repo_root),
        is_git_repo=False,
        recent_workspaces=tuple(recent_workspaces),
    )


async def inspect_repo_info(
    repo_root: Path, recent_workspaces: Sequence[str], run_git_fn: GitRunner = run_git
) -> WorkspaceInfo:
    await ensure_harness_excluded(repo_root)
    br_c, br_out, _ = await run_git_fn(
        repo_root, ("symbolic-ref", "--quiet", "--short", "HEAD"), False
    )
    hd_c, hd_out, _ = await run_git_fn(
        repo_root, ("rev-parse", "--quiet", "--verify", "HEAD"), False
    )
    branch = br_out.strip() if br_c == 0 else ("HEAD" if hd_c == 0 else None)
    return WorkspaceInfo(
        workspace_id=workspace_id_for_resolved(repo_root),
        repo_root=str(repo_root),
        branch=branch,
        head_commit=hd_out.strip() if hd_c == 0 else None,
        is_git_repo=True,
        recent_workspaces=tuple(recent_workspaces),
    )
