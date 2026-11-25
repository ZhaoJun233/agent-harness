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


def _parse_diff_stats(diff_text: str) -> tuple[DiffFileStat, ...]:
    stats: list[DiffFileStat] = []
    for block in DIFF_BLOCK_RE.split(diff_text)[1:]:
        lines = block.splitlines()
        if not lines:
            continue
        header = lines[0]
        b_idx = header.rfind(" b/")
        path = header[b_idx + 3 :] if b_idx != -1 else header
        head_slice = lines[:HEADER_SCAN_LINES]
        status: Literal["modified", "added", "deleted", "renamed"] = "modified"
        if any(line.startswith("new file mode") for line in head_slice):
            status = "added"
        elif any(line.startswith("deleted file mode") for line in head_slice):
            status = "deleted"
        elif any(line.startswith("rename from ") for line in head_slice):
            status = "renamed"
        adds = sum(1 for ln in lines if ln.startswith("+") and not ln.startswith("+++"))
        dels = sum(1 for ln in lines if ln.startswith("-") and not ln.startswith("---"))
        stats.append(DiffFileStat(path=path, additions=adds, deletions=dels, status=status))
    return tuple(stats)


async def collect_worktree_diff(
    worktree_path: Path, base_commit: str, ignored_names: frozenset[str]
) -> tuple[str, tuple[DiffFileStat, ...]]:
    excludes = [f":(exclude){name}" for name in sorted(ignored_names)]
    _, tracked_diff, _ = await run_git(
        worktree_path, ("diff", "--no-ext-diff", base_commit, "--", ".", *excludes)
    )
    _, untracked_out, _ = await run_git(
        worktree_path, ("ls-files", "--others", "--exclude-standard")
    )
    untracked_rels = [
        rel
        for rel in untracked_out.splitlines()
        if rel
        and rel.split("/")[0] not in ignored_names
        and not is_private_env_name(rel.split("/")[0])
        and not rel.startswith(".harness/")
    ]
    untracked_diff = await asyncio.to_thread(
        _format_untracked_diff_sync, worktree_path, untracked_rels
    )
    combined = tracked_diff + untracked_diff
    return combined, _parse_diff_stats(combined)
