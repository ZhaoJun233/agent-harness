"""Git Worktree 隔离舱增量 Diff 采集、未跟踪文件安全渲染与统计解析纯函数。"""

from __future__ import annotations

import asyncio
import os
import re
from collections.abc import Sequence
from pathlib import Path
from typing import Literal

from core.env_manifest import is_private_git_path, is_safe_rel_entry, is_valid_commit_sha
from core.git_ops import run_git
from core.worktree_env import is_private_env_name
from models.errors import HTTP_CONFLICT, ErrorCode, HarnessError
from models.schemas import DiffFileStat

MAX_UNTRACKED_DIFF_BYTES = 524_288
MAX_TOTAL_DIFF_BYTES = 2 * 1024 * 1024
MIN_AB_HEADER_LEN = 5
MIN_QUOTED_LEN = 2
DIFF_BLOCK_RE = re.compile(r"^diff --git ", re.MULTILINE)
OCTAL_ESCAPE_RE = re.compile(r"^[0-7]{3}")
C_ESCAPE_PAIRS: tuple[tuple[str, int], ...] = (
    ("\\", 0x5C),
    ('"', 0x22),
    ("n", 0x0A),
    ("r", 0x0D),
    ("t", 0x09),
    ("b", 0x08),
    ("f", 0x0C),
)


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


def _format_untracked_diff_sync(
    worktree_path: Path, rel_paths: Sequence[str], max_bytes: int = MAX_TOTAL_DIFF_BYTES
) -> str:
    if max_bytes <= 0:
        return ""
    parts: list[str] = []
    used = 0
    for rel in rel_paths:
        rendered = _render_untracked_file(worktree_path / rel, rel)
        if not rendered:
            continue
        encoded_len = len(rendered.encode("utf-8", errors="replace"))
        if used + encoded_len > max_bytes:
            break
        parts.append(rendered)
        used += encoded_len
    return "".join(parts)


def _scan_private_root_names_sync(worktree_path: Path) -> set[str]:
    if not worktree_path.is_dir():
        return set()
    with os.scandir(worktree_path) as it:
        return {entry.name for entry in it if is_private_env_name(entry.name)}


def _unquote_git_path(raw: str) -> str:
    trimmed = raw.rstrip("\t")
    if len(trimmed) < MIN_QUOTED_LEN or not trimmed.startswith('"') or not trimmed.endswith('"'):
        return trimmed
    escape_map = dict(C_ESCAPE_PAIRS)
    inner = trimmed[1:-1]
    buf = bytearray()
    idx = 0
    while idx < len(inner):
        ch = inner[idx]
        if ch == "\\" and idx + 1 < len(inner):
            octal = OCTAL_ESCAPE_RE.match(inner[idx + 1 :])
            if octal:
                buf.append(int(octal.group(0), 8))
                idx += 4
                continue
            esc = inner[idx + 1]
            if esc in escape_map:
                buf.append(escape_map[esc])
            else:
                buf.extend(esc.encode("utf-8"))
            idx += 2
            continue
        buf.extend(ch.encode("utf-8"))
        idx += 1
    return bytes(buf).decode("utf-8", errors="replace")


def _strip_diff_prefix(raw_path: str, prefix: str) -> str:
    decoded = _unquote_git_path(raw_path)
    return decoded[len(prefix) :] if decoded.startswith(prefix) else decoded


def _split_header_path(header: str) -> str:
    if header.startswith('"'):
        second_quote = header.rfind(' "b/')
        if second_quote != -1:
            return _strip_diff_prefix(header[second_quote + 1 :], "b/")
    if header.startswith("a/") and (len(header) - MIN_AB_HEADER_LEN) % 2 == 0:
        mid = 2 + (len(header) - MIN_AB_HEADER_LEN) // 2
        if header[mid : mid + 3] == " b/" and header[2:mid] == header[mid + 3 :]:
            return header[mid + 3 :]
    b_idx = header.rfind(" b/")
    return header[b_idx + 3 :] if b_idx != -1 else _unquote_git_path(header)


def _extract_block_path(header: str, head_slice: Sequence[str]) -> str:
    for line in head_slice:
        if line.startswith("rename to "):
            return _unquote_git_path(line[10:])
    for line in head_slice:
        if line.startswith("+++ ") and line != "+++ /dev/null":
            return _strip_diff_prefix(line[4:], "b/")
    for line in head_slice:
        if line.startswith("--- ") and line != "--- /dev/null":
            return _strip_diff_prefix(line[4:], "a/")
    return _split_header_path(header)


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
        first_hunk = next((i for i, ln in enumerate(lines) if ln.startswith("@@ ")), len(lines))
        head_slice = lines[:first_hunk]
        path = _extract_block_path(lines[0], head_slice)
        status = _extract_block_status(head_slice)
        adds, dels = _count_hunk_lines(lines)
        stats.append(DiffFileStat(path=path, additions=adds, deletions=dels, status=status))
    return tuple(stats)


def _truncate_diff_bytes(diff_text: str, max_bytes: int = MAX_TOTAL_DIFF_BYTES) -> str:
    raw = diff_text.encode("utf-8", errors="replace")
    if len(raw) <= max_bytes:
        return diff_text
    cut = raw[:max_bytes].decode("utf-8", errors="ignore")
    last_nl = cut.rfind("\n")
    return (cut[: last_nl + 1] if last_nl > 0 else cut) + "\n... [diff truncated]\n"


async def collect_worktree_diff(
    worktree_path: Path, base_commit: str, ignored_names: frozenset[str]
) -> tuple[str, tuple[DiffFileStat, ...]]:
    if not is_valid_commit_sha(base_commit):
        raise HarnessError(
            ErrorCode.CONFLICT, f"Invalid base_commit SHA: '{base_commit}'", HTTP_CONFLICT
        )
    disk_envs = await asyncio.to_thread(_scan_private_root_names_sync, worktree_path)
    _, tracked_list, _ = await run_git(worktree_path, ("ls-files", "-z"))
    _, base_paths, _ = await run_git(
        worktree_path, ("ls-tree", "--name-only", "-r", "-z", base_commit)
    )
    private_tracked = {
        rel
        for listing in (tracked_list, base_paths)
        for rel in listing.split("\0")
        if rel and _protected_diff_path(rel)
    }
    safe_ignored = {name for name in ignored_names if is_safe_rel_entry(name)}
    excluded_top = safe_ignored | disk_envs | {".harness", ".lockbay", "node_modules"}
    exclude_specs = [f":(literal,exclude){p}" for p in sorted(excluded_top | private_tracked)]
    _, tracked_diff, _ = await run_git(
        worktree_path, ("diff", "--no-ext-diff", base_commit, "--", ".", *exclude_specs)
    )
    tracked_capped = _truncate_diff_bytes(tracked_diff)
    _, untracked_out, _ = await run_git(
        worktree_path, ("ls-files", "--others", "--exclude-standard", "-z")
    )
    untracked_rels = [
        rel
        for rel in untracked_out.split("\0")
        if rel and rel.split("/")[0] not in excluded_top and not _protected_diff_path(rel)
    ]
    rem = max(0, MAX_TOTAL_DIFF_BYTES - len(tracked_capped.encode("utf-8", errors="replace")))
    untracked_diff = await asyncio.to_thread(
        _format_untracked_diff_sync, worktree_path, untracked_rels, rem
    )
    combined = tracked_capped + untracked_diff
    return combined, _parse_diff_stats(combined)


def _protected_diff_path(rel: str) -> bool:
    parts = rel.replace("\\", "/").lower().split("/")
    return bool(
        {".lockbay", ".harness", "node_modules"}.intersection(parts)
    ) or is_private_git_path(rel)
