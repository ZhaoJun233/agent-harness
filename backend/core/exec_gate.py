"""执行前 custom_cmd、验收前 verify_cmd、依赖接力与任务状态辅助纯协程。"""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable, Sequence
from pathlib import Path
from typing import Literal

from pydantic import BaseModel, ConfigDict

from core.events import EventPublisher
from core.git_ops import is_branch_merged_into_head, is_commit_ancestor
from core.local_endpoint import DEFAULT_PORT
from core.policy import PolicyProxy, PolicySubject
from core.policy_rules import evaluate_command
from core.pty_runner import PtyRunner, PtyRunResult
from core.slot_registry import SlotRegistry
from core.terminal_hub import TerminalHub
from core.worktree import WorktreeManager
from core.worktree_guards import resolve_commit_chain, validate_parent_inheritable
from db.blackboard import BlackboardDB
from models.errors import HTTP_FORBIDDEN, ErrorCode, HarnessError
from models.requests import StartAgentRequest, TaskPatch
from models.schemas import (
    AgentStatus,
    CliPresetId,
    OrchestratorConfig,
    RiskLevel,
    TaskSpec,
    TaskStatus,
)
from models.ws import TaskUpdatedEvent

DEFAULT_SLOTS = ("agent-1", "agent-2", "agent-3", "agent-4")
IDLE_POLL_SEC = 0.35
DEFER_BACKOFF_SEC = 0.25


class OrchestratorDeps(BaseModel):
    model_config = ConfigDict(frozen=True, arbitrary_types_allowed=True)

    db: BlackboardDB
    worktrees: WorktreeManager
    hub: TerminalHub
    policy: PolicyProxy
    events: EventPublisher
    slots: SlotRegistry
    api_port: int = DEFAULT_PORT
    workspace_id: str | None = None


async def _evaluate_and_wait(
    policy: PolicyProxy,
    subject: PolicySubject,
    command: str,
    cwd: Path,
    on_output: Callable[[str], Awaitable[None]],
) -> tuple[bool, str]:
    decision, req = await policy.evaluate(subject, command, cwd)
    if decision.risk_level == RiskLevel.SAFE:
        return True, decision.reason
    if decision.risk_level == RiskLevel.BLOCKED or req is None:
        await on_output(f"\r\n[Policy BLOCKED] {decision.reason}\r\n")
        return False, decision.reason
    await on_output(f"\r\n[Policy PAUSED] Awaiting approval ({req.request_id}): {req.reason}\r\n")
    resolved = await policy.wait_for_approval(req.request_id)
    if resolved.approved:
        await on_output("\r\n[Policy APPROVED] Continuing execution.\r\n")
        return True, decision.reason
    await on_output("\r\n[Policy DENIED] Command rejected.\r\n")
    return False, "Command rejected by user"


async def gate_custom_command(
    policy: PolicyProxy,
    subject: PolicySubject,
    command: str | None,
    cwd: Path,
    on_output: Callable[[str], Awaitable[None]],
) -> tuple[bool, str]:
    if not command or not command.strip():
        return True, ""
    return await _evaluate_and_wait(policy, subject, command, cwd, on_output)


async def gate_verify_command(
    policy: PolicyProxy,
    subject: PolicySubject,
    verify_cmd: str | None,
    cwd: Path,
    on_output: Callable[[str], Awaitable[None]],
) -> bool:
    if not verify_cmd or not verify_cmd.strip():
        return True
    allowed, _ = await _evaluate_and_wait(policy, subject, verify_cmd, cwd, on_output)
    return allowed


def ensure_verify_cmd_not_blocked(
    verify_cmd: str | None, eval_cwd: Path, repo_root: Path, wt_root: Path | None
) -> None:
    if not verify_cmd or not verify_cmd.strip():
        return
    decision = evaluate_command(verify_cmd, eval_cwd, repo_root, wt_root)
    if decision.risk_level == RiskLevel.BLOCKED:
        raise HarnessError(ErrorCode.FORBIDDEN, decision.reason, HTTP_FORBIDDEN)


async def prepare_manual_start(
    policy: PolicyProxy, repo_root: Path, agent_id: str, req: StartAgentRequest
) -> tuple[str | None, AgentStatus]:
    wt_root = repo_root / ".harness" / "worktrees" / agent_id if req.use_worktree else None
    eval_cwd = wt_root if wt_root is not None else repo_root
    await asyncio.to_thread(
        ensure_verify_cmd_not_blocked, req.verify_cmd, eval_cwd, repo_root, wt_root
    )
    if req.preset_id != CliPresetId.CUSTOM or not req.custom_cmd:
        return None, AgentStatus.RUNNING
    subject = PolicySubject(
        agent_id=agent_id, task_id=None, workspace_root=repo_root, worktree_root=wt_root
    )
    decision, pending = await policy.evaluate(subject, req.custom_cmd, eval_cwd)
    if decision.risk_level == RiskLevel.BLOCKED:
        raise HarnessError(ErrorCode.FORBIDDEN, decision.reason, HTTP_FORBIDDEN)
    if decision.risk_level == RiskLevel.REQUIRES_APPROVAL and pending is not None:
        return pending.request_id, AgentStatus.WAITING_APPROVAL
    return None, AgentStatus.RUNNING


def round_succeeded(res: PtyRunResult, has_verify: bool) -> bool:
    if res.timed_out or res.killed or res.verify_denied or res.main_exit_code != 0:
        return False
    return res.verify_exit_code == 0 if has_verify else True


def needs_autofix(res: PtyRunResult, round_num: int, auto_fix: bool) -> bool:
    return (
        round_num == 1
        and auto_fix
        and not res.timed_out
        and not res.killed
        and not res.verify_denied
        and res.main_exit_code == 0
        and res.verify_exit_code not in (None, 0)
    )


async def collect_protected_worktrees(repo_root: Path, tasks: Sequence[TaskSpec]) -> frozenset[str]:
    by_id = {task.task_id: task for task in tasks}
    dep_wt_ids: list[str] = []
    for task in tasks:
        if task.status == TaskStatus.COMPLETED:
            continue
        for dep in task.depends_on:
            parent = by_id.get(dep)
            if parent is None or not parent.worktree_id:
                continue
            if parent.status == TaskStatus.COMPLETED:
                if parent.snapshot_commit and await is_commit_ancestor(
                    repo_root, parent.snapshot_commit, "HEAD"
                ):
                    continue
                if not parent.snapshot_commit and await is_branch_merged_into_head(
                    repo_root, f"harness/{parent.worktree_id}"
                ):
                    continue
            dep_wt_ids.append(parent.worktree_id)
    return frozenset(dep_wt_ids)


async def resolve_task_base_ref(
    db: BlackboardDB, repo_root: Path, deps: tuple[str, ...]
) -> str | None:
    if not deps:
        return None
    by_id = {item.task_id: item for item in await db.list_tasks()}
    required_refs: list[str] = []
    for dep_id in dict.fromkeys(deps):
        parent = by_id.get(dep_id)
        if parent is None or parent.status != TaskStatus.COMPLETED:
            raise HarnessError(
                ErrorCode.VALIDATION_ERROR,
                f"Dependency task '{dep_id}' is missing or not completed",
            )
        try:
            snap_ref = await validate_parent_inheritable(repo_root, parent)
        except HarnessError as exc:
            raise HarnessError(ErrorCode.VALIDATION_ERROR, exc.message) from exc
        required_refs.append(snap_ref.commit_sha if snap_ref is not None else "HEAD")
    return await resolve_commit_chain(repo_root, required_refs)


async def defer_claimed_task(
    db: BlackboardDB, events: EventPublisher, task: TaskSpec
) -> Literal["deferred"]:
    patch = TaskPatch(
        status=TaskStatus.PENDING,
        assigned_agent_id=None,
        attempt_count=max(0, task.attempt_count - 1),
    )
    reverted = await db.update_task(task.task_id, patch)
    await events.publish(TaskUpdatedEvent(payload=reverted))
    return "deferred"


def ensure_custom_cmd_allowed(custom_cmd: str, repo_root: Path, api_port: int) -> None:
    decision = evaluate_command(custom_cmd, repo_root, repo_root, None, api_port)
    if decision.risk_level == RiskLevel.BLOCKED:
        raise HarnessError(ErrorCode.FORBIDDEN, decision.reason, HTTP_FORBIDDEN)


async def validate_orchestrator_custom_cmd(
    config: OrchestratorConfig, repo_root: Path, api_port: int
) -> None:
    if config.preset_id == CliPresetId.CUSTOM and config.custom_cmd:
        await asyncio.to_thread(ensure_custom_cmd_allowed, config.custom_cmd, repo_root, api_port)


async def cancel_and_drain_sessions(
    w_tasks: Sequence[asyncio.Task[object]],
    e_tasks: Sequence[asyncio.Task[object]],
    runners: Sequence[PtyRunner],
) -> None:
    for task in (*w_tasks, *e_tasks):
        task.cancel()
    for runner in runners:
        await runner.kill()
    if w_tasks:
        await asyncio.gather(*w_tasks, return_exceptions=True)
    if e_tasks:
        await asyncio.gather(*e_tasks, return_exceptions=True)
