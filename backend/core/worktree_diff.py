"""Git Worktree 隔离舱增量 Diff 采集、未跟踪文件安全渲染与统计解析纯函数。"""

from __future__ import annotations

import asyncio
import os
import re
from collections.abc import Sequence
from pathlib import Path
from typing import Literal

from core.git_ops import run_git
from core.worktree_env import is_private_env_name
from models.schemas import DiffFileStat

MAX_UNTRACKED_DIFF_BYTES = 524_288
HEADER_SCAN_LINES = 6
MIN_AB_HEADER_LEN = 5
DIFF_BLOCK_RE = re.compile(r"^diff --git ", re.MULTILINE)


def _binary_diff_stub(rel: str) -> str:
    return (
        f"diff --git a/{rel} b/{rel}\nnew file mode 100644\n"
        f"Binary files /dev/null and b/{rel} differ\n"
    )


def _render_untracked_file(file_path: Path, rel: str) -> str:
    if os.path.islink(file_path) or os.path.isjunction(file_path):
        return ""
    try:
        if not file_path.is_file():
            return ""
        if file_path.stat().st_size > MAX_UNTRACKED_DIFF_BYTES:
            return _binary_diff_stub(rel)
        raw = file_path.read_bytes()
    except OSError:
        return ""
    if b"\x00" in raw:
        return _binary_diff_stub(rel)
    lines = raw.decode("utf-8", errors="replace").splitlines()
    body = "\n".join(f"+{line}" for line in lines)
    hunk = f"@@ -0,0 +1,{len(lines)} @@\n{body}\n" if lines else ""
    return f"diff --git a/{rel} b/{rel}\nnew file mode 100644\n--- /dev/null\n+++ b/{rel}\n{hunk}"


def _format_untracked_diff_sync(worktree_path: Path, rel_paths: Sequence[str]) -> str:
    return "".join(_render_untracked_file(worktree_path / rel, rel) for rel in rel_paths)


def _scan_private_root_names_sync(worktree_path: Path) -> set[str]:
    if not worktree_path.is_dir():
        return set()
    with os.scandir(worktree_path) as it:
        return {entry.name for entry in it if is_private_env_name(entry.name)}


def _extract_block_path(header: str, head_slice: Sequence[str]) -> str:
    for line in head_slice:
        if line.startswith("rename to "):
            return line[10:]
    for line in head_slice:
        if line.startswith("+++ b/"):
            return line[6:].rstrip("\t")
    for line in head_slice:
        if line.startswith("--- a/"):
            return line[6:].rstrip("\t")
    if header.startswith("a/") and (len(header) - MIN_AB_HEADER_LEN) % 2 == 0:
        mid = 2 + (len(header) - MIN_AB_HEADER_LEN) // 2
        if header[mid : mid + 3] == " b/" and header[2:mid] == header[mid + 3 :]:
            return header[mid + 3 :]
    b_idx = header.rfind(" b/")
    return header[b_idx + 3 :] if b_idx != -1 else header


def _extract_block_status(
    head_slice: Sequence[str],
) -> Literal["modified", "added", "deleted", "renamed"]:
    if any(line.startswith("new file mode") for line in head_slice):
        return "added"
    if any(line.startswith("deleted file mode") for line in head_slice):
        return "deleted"
    if any(line.startswith("rename from ") for line in head_slice):
        return "renamed"
    return "modified"


def _count_hunk_lines(lines: Sequence[str]) -> tuple[int, int]:
    adds = 0
    dels = 0
    in_hunk = False
    for ln in lines[1:]:
        if ln.startswith("@@ "):
            in_hunk = True
            continue
        if not in_hunk:
            continue
        if ln.startswith("+"):
            adds += 1
        elif ln.startswith("-"):
            dels += 1
    return adds, dels


def _parse_diff_stats(diff_text: str) -> tuple[DiffFileStat, ...]:
    stats: list[DiffFileStat] = []
    for block in DIFF_BLOCK_RE.split(diff_text)[1:]:
        lines = block.splitlines()
        if not lines:
            continue
        head_slice = lines[:HEADER_SCAN_LINES]
        path = _extract_block_path(lines[0], head_slice)
        status = _extract_block_status(head_slice)
        adds, dels = _count_hunk_lines(lines)
        stats.append(DiffFileStat(path=path, additions=adds, deletions=dels, status=status))
    return tuple(stats)


async def collect_worktree_diff(
    worktree_path: Path, base_commit: str, ignored_names: frozenset[str]
) -> tuple[str, tuple[DiffFileStat, ...]]:
    disk_envs = await asyncio.to_thread(_scan_private_root_names_sync, worktree_path)
    _, tracked_list, _ = await run_git(worktree_path, ("ls-files", "-z"), check=False)
    staged_envs = {
        rel.split("/")[0] for rel in tracked_list.split("\0") if rel and is_private_env_name(rel)
    }
    excluded_all = ignored_names | disk_envs | staged_envs | {".harness"}
    excludes = [f":(exclude){name}" for name in sorted(excluded_all)]
    _, tracked_diff, _ = await run_git(
        worktree_path, ("diff", "--no-ext-diff", base_commit, "--", ".", *excludes)
    )
    _, untracked_out, _ = await run_git(
        worktree_path, ("ls-files", "--others", "--exclude-standard", "-z")
    )
    untracked_rels = [
        rel
        for rel in untracked_out.split("\0")
        if rel
        and rel.split("/")[0] not in excluded_all
        and not is_private_env_name(rel.split("/")[0])
    ]
    untracked_diff = await asyncio.to_thread(
        _format_untracked_diff_sync, worktree_path, untracked_rels
    )
    combined = tracked_diff + untracked_diff
    return combined, _parse_diff_stats(combined)
