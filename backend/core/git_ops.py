"""Git 异步子进程封装、排除规则注入、快照提交、Diff 采集与退避删除纯函数。"""

from __future__ import annotations

import asyncio
import os
import shutil
import stat
from collections.abc import Sequence
from pathlib import Path
from typing import Literal

from models.errors import HTTP_CONFLICT, HTTP_INTERNAL_ERROR, ErrorCode, HarnessError
from models.schemas import DiffFileStat

REMOVE_MAX_RETRIES = 5


def _git_env() -> dict[str, str]:
    env = os.environ.copy()
    env["GIT_TERMINAL_PROMPT"] = "0"
    return env


async def run_git(cwd: Path, args: Sequence[str], check: bool = True) -> tuple[int, str, str]:
    proc = await asyncio.create_subprocess_exec(
        "git",
        "-c",
        "core.quotepath=false",
        *args,
        cwd=str(cwd),
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
        env=_git_env(),
    )
    out_bytes, err_bytes = await proc.communicate()
    code = proc.returncode if proc.returncode is not None else 1
    stdout = out_bytes.decode("utf-8", errors="replace")
    stderr = err_bytes.decode("utf-8", errors="replace")
    if check and code != 0:
        detail = stderr.strip() or stdout.strip() or f"git {' '.join(args)} failed"
        raise HarnessError(ErrorCode.GIT_ERROR, detail, HTTP_INTERNAL_ERROR)
    return code, stdout, stderr


async def git_commit_args(cwd: Path) -> tuple[str, ...]:
    code_name, name_out, _ = await run_git(cwd, ("config", "user.name"), check=False)
    code_mail, mail_out, _ = await run_git(cwd, ("config", "user.email"), check=False)
    if code_name == 0 and name_out.strip() and code_mail == 0 and mail_out.strip():
        return ()
    return ("-c", "user.name=Agent Harness", "-c", "user.email=harness@localhost")


def _append_exclude_lines_sync(exclude_file: Path, patterns: Sequence[str]) -> None:
    exclude_file.parent.mkdir(parents=True, exist_ok=True)
    existing = exclude_file.read_text(encoding="utf-8") if exclude_file.is_file() else ""
    existing_lines = {line.strip() for line in existing.splitlines()}
    missing = [pat for pat in patterns if pat not in existing_lines]
    if not missing:
        return
    prefix = "" if not existing or existing.endswith("\n") else "\n"
    exclude_file.write_text(existing + prefix + "\n".join(missing) + "\n", encoding="utf-8")


async def ensure_harness_excluded(repo_root: Path, extra_patterns: Sequence[str] = ()) -> None:
    code, out, _ = await run_git(repo_root, ("rev-parse", "--git-common-dir"), check=False)
    if code != 0:
        return
    common_dir = Path(out.strip())
    if not common_dir.is_absolute():
        common_dir = repo_root / common_dir
    patterns = [".harness/", *extra_patterns]
    await asyncio.to_thread(_append_exclude_lines_sync, common_dir / "info" / "exclude", patterns)


async def create_snapshot_commit(
    worktree_path: Path, message: str, excluded_paths: Sequence[str] = ()
) -> str:
    await run_git(worktree_path, ("add", "-A"))
    if excluded_paths:
        await run_git(
            worktree_path,
            ("rm", "-r", "--cached", "--ignore-unmatch", "--", *excluded_paths),
            check=False,
        )
    diff_code, _, _ = await run_git(worktree_path, ("diff", "--cached", "--quiet"), check=False)
    if diff_code != 0:
        identity = await git_commit_args(worktree_path)
        await run_git(worktree_path, (*identity, "commit", "-m", message))
    _, head_out, _ = await run_git(worktree_path, ("rev-parse", "HEAD"))
    return head_out.strip()


def _format_untracked_diff_sync(worktree_path: Path, rel_paths: Sequence[str]) -> str:
    chunks: list[str] = []
    for rel in rel_paths:
        file_path = worktree_path / rel
        if not file_path.is_file():
            continue
        raw = file_path.read_bytes()
        if b"\x00" in raw:
            chunks.append(
                f"diff --git a/{rel} b/{rel}\nnew file mode 100644\n"
                f"Binary files /dev/null and b/{rel} differ\n"
            )
            continue
        lines = raw.decode("utf-8", errors="replace").splitlines()
        count = len(lines)
        body = "\n".join(f"+{line}" for line in lines)
        hunk = f"@@ -0,0 +1,{count} @@\n{body}\n" if count > 0 else ""
        chunks.append(
            f"diff --git a/{rel} b/{rel}\nnew file mode 100644\n--- /dev/null\n+++ b/{rel}\n{hunk}"
        )
    return "".join(chunks)


def _parse_diff_stats(diff_text: str) -> tuple[DiffFileStat, ...]:
    stats: list[DiffFileStat] = []
    for block in diff_text.split("diff --git "):
        if not block.strip():
            continue
        lines = block.splitlines()
        header = lines[0]
        b_idx = header.rfind(" b/")
        path = header[b_idx + 3 :] if b_idx != -1 else header
        status: Literal["modified", "added", "deleted", "renamed"] = "modified"
        if any(line.startswith("new file mode") for line in lines[:5]):
            status = "added"
        elif any(line.startswith("deleted file mode") for line in lines[:5]):
            status = "deleted"
        elif any(line.startswith("rename from ") for line in lines[:6]):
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
        if rel and rel.split("/")[0] not in ignored_names and not rel.startswith(".harness/")
    ]
    untracked_diff = await asyncio.to_thread(
        _format_untracked_diff_sync, worktree_path, untracked_rels
    )
    combined = tracked_diff + untracked_diff
    return combined, _parse_diff_stats(combined)


async def resolve_dependency_base(
    repo_root: Path, parent_worktree_ids: Sequence[str]
) -> str | None:
    unmerged: list[str] = []
    for wt_id in dict.fromkeys(parent_worktree_ids):
        branch = f"harness/{wt_id}"
        exists_code, _, _ = await run_git(
            repo_root, ("rev-parse", "--verify", "--quiet", f"refs/heads/{branch}"), check=False
        )
        if exists_code != 0:
            continue
        anc_code, _, _ = await run_git(
            repo_root, ("merge-base", "--is-ancestor", branch, "HEAD"), check=False
        )
        if anc_code != 0:
            unmerged.append(branch)
    if len(unmerged) > 1:
        raise HarnessError(
            ErrorCode.CONFLICT,
            f"Multiple unmerged parent branches: {', '.join(unmerged)}",
            HTTP_CONFLICT,
        )
    return unmerged[0] if unmerged else None


def _on_rm_error(func: object, path: str, exc: BaseException) -> None:
    os.chmod(path, stat.S_IWRITE)
    if callable(func):
        func(path)


def _rmtree_sync(target: Path) -> None:
    if target.exists():
        shutil.rmtree(target, onexc=_on_rm_error)


async def force_remove_dir(target: Path) -> None:
    for attempt in range(REMOVE_MAX_RETRIES):
        try:
            await asyncio.to_thread(_rmtree_sync, target)
            return
        except OSError:
            if attempt + 1 == REMOVE_MAX_RETRIES:
                raise
            await asyncio.sleep(0.08 * (attempt + 1))
