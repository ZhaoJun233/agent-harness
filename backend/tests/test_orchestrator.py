from __future__ import annotations

import asyncio
import sys
from pathlib import Path

from core.git_ops import git_commit_args, run_git
from core.runtime import WorkspaceRuntime
from core.task_logger import read_clean_task_log
from models.errors import ErrorCode, HarnessError
from models.requests import (
    CreateTaskRequest,
    ResolveApprovalRequest,
    RetryTaskRequest,
    StartAgentRequest,
)
from models.schemas import AgentStatus, CliPresetId, OrchestratorConfig, TaskStatus


def _seed_files_sync(repo: Path) -> None:
    repo.mkdir(parents=True, exist_ok=True)
    (repo / "README.md").write_text("seed\n", encoding="utf-8")


async def _init_repo(repo: Path) -> None:
    await asyncio.to_thread(_seed_files_sync, repo)
    await run_git(repo, ("init", "-b", "main"))
    await run_git(repo, ("config", "user.name", "Test"))
    await run_git(repo, ("config", "user.email", "t@local"))
    await run_git(repo, ("add", "-A"))
    identity = await git_commit_args(repo)
    await run_git(repo, (*identity, "commit", "-m", "init"))


def _create_two_round_script(repo: Path) -> str:
    py = sys.executable.replace("\\", "/")
    script_body = (
        "from pathlib import Path; import os\n"
        "p = Path('attempt.txt')\n"
        "n = int(p.read_text()) + 1 if p.exists() else 1\n"
        "p.write_text(str(n))\n"
        "print(os.environ['HARNESS_API_URL'], flush=True)\n"
        "pf = Path(os.environ['HARNESS_PROMPT_FILE']).read_text()\n"
        "Path(f'prompt_r{n}.txt').write_text(pf)\n"
        "print(f'ROUND_{n}_RUN', flush=True)\n"
    )
    runner_py = repo / ".harness_helper.py"
    runner_py.write_text(script_body, encoding="utf-8")
    return f'"{py}" .harness_helper.py'


def _verify_fail_first_cmd() -> str:
    py = sys.executable.replace("\\", "/")
    code = (
        "from pathlib import Path; import sys; "
        "n = int(Path('attempt.txt').read_text()); "
        "print(f'VERIFY_{n}', flush=True); "
        "sys.exit(0 if n >= 2 else 1)"
    )
    return f'"{py}" -c "{code}"'


async def _wait_for_task(rt: WorkspaceRuntime, task_id: str, wanted: TaskStatus) -> None:
    for _ in range(100):
        tasks = await rt.board.list_tasks()
        matched = [t for t in tasks if t.task_id == task_id]
        if matched and matched[0].status == wanted:
            return
        await asyncio.sleep(0.1)
    raise AssertionError(f"Task {task_id} did not reach {wanted}")


async def test_orchestrator_autofix_one_round_and_no_autofix(tmp_path: Path) -> None:
    repo = tmp_path / "repo"
    await _init_repo(repo)
    cmd = await asyncio.to_thread(_create_two_round_script, repo)
    await run_git(repo, ("add", ".harness_helper.py"))
    identity = await git_commit_args(repo)
    await run_git(repo, (*identity, "commit", "-m", "add helper"))
    verify_cmd = _verify_fail_first_cmd()

    rt = WorkspaceRuntime(repo, api_port=18421)
    await rt.startup()
    try:
        t1 = await rt.board.create_task(
            CreateTaskRequest(
                title="Autofix Task", prompt="Initial instructions", verify_cmd=verify_cmd
            )
        )
        cfg = OrchestratorConfig(
            agent_ids=("agent-1",),
            preset_id=CliPresetId.CUSTOM,
            custom_cmd=cmd,
            auto_fix=True,
            task_timeout_sec=15.0,
            verify_timeout_sec=10.0,
        )
        await rt.orchestrator.start_orchestrator(cfg)
        await _wait_for_task(rt, t1.task_id, TaskStatus.COMPLETED)
        await rt.orchestrator.stop_orchestrator()

        log_text = await read_clean_task_log(repo, t1.task_id)
        assert "=== Round 1 (Initial) ===" in log_text
        assert "=== Round 2 (Auto-Fix) ===" in log_text
        assert "ROUND_1_RUN" in log_text and "ROUND_2_RUN" in log_text
        assert "http://127.0.0.1:18421" in log_text

        t2 = await rt.board.create_task(
            CreateTaskRequest(title="No Autofix", prompt="Single pass", verify_cmd=verify_cmd)
        )
        cfg_no_fix = cfg.model_copy(update={"auto_fix": False})
        await rt.orchestrator.start_orchestrator(cfg_no_fix)
        await _wait_for_task(rt, t2.task_id, TaskStatus.FAILED)
        await rt.orchestrator.stop_orchestrator()
        assert await rt.board.retry_task(t2.task_id, RetryTaskRequest(prompt="Fixed prompt"))
    finally:
        await rt.shutdown()


async def test_manual_agent_approval_block_and_kill(tmp_path: Path) -> None:
    repo = tmp_path / "repo"
    await _init_repo(repo)
    rt = WorkspaceRuntime(repo)
    await rt.startup()
    try:
        try:
            await rt.orchestrator.start_manual_agent(
                "agent-1", StartAgentRequest(preset_id=CliPresetId.CUSTOM, custom_cmd="rm -rf /")
            )
            raise AssertionError("Expected HarnessError FORBIDDEN")
        except HarnessError as exc:
            assert exc.code == ErrorCode.FORBIDDEN

        slot = await rt.orchestrator.start_manual_agent(
            "agent-2",
            StartAgentRequest(
                preset_id=CliPresetId.CUSTOM,
                custom_cmd="git push origin main",
                use_worktree=False,
            ),
        )
        assert slot.status == AgentStatus.WAITING_APPROVAL
        pending = rt.policy.list_pending()
        assert len(pending) == 1
        await rt.policy.resolve_approval(
            pending[0].request_id, ResolveApprovalRequest(approved=False)
        )
        await asyncio.sleep(0.05)

        py = sys.executable.replace("\\", "/")
        long_cmd = f'"{py}" -c "import time; print(\'BUSY\', flush=True); time.sleep(20)"'
        long_slot = await rt.orchestrator.start_manual_agent(
            "agent-1",
            StartAgentRequest(
                preset_id=CliPresetId.CUSTOM, custom_cmd=long_cmd, use_worktree=False
            ),
        )
        assert long_slot.status == AgentStatus.RUNNING
        await asyncio.sleep(0.15)
        res = await rt.orchestrator.kill_agent("agent-1")
        assert res.killed is True
    finally:
        await rt.shutdown()
