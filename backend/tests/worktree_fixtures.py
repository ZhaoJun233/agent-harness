import asyncio
import os
from pathlib import Path

from core.git_ops import run_git


async def init_repo(repo: Path) -> None:
    await asyncio.to_thread(repo.mkdir, parents=True, exist_ok=True)
    await asyncio.to_thread((repo / "README.md").write_text, "base\n", encoding="utf-8")
    await run_git(repo, ("init", "-b", "main"))
    await run_git(repo, ("config", "user.name", "Test"))
    await run_git(repo, ("config", "user.email", "t@local"))
    await run_git(repo, ("add", "README.md"))
    await run_git(repo, ("commit", "-m", "init"))


async def link_dir(link_path: Path, target_dir: Path) -> None:
    if os.name == "nt":
        proc = await asyncio.create_subprocess_exec(
            "cmd",
            "/c",
            "mklink",
            "/J",
            str(link_path),
            str(target_dir),
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        await proc.communicate()
        assert proc.returncode == 0
    else:
        await asyncio.to_thread(os.symlink, str(target_dir), str(link_path), True)
