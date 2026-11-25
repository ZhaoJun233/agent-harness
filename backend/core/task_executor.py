"""单任务隔离舱执行、前置依赖接力校验、Verify-on-Stop 与单次 1 轮回炉执行器。"""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable
from pathlib import Path
from typing import Literal

from pydantic import BaseModel, ConfigDict

from core.compressor import summarize_output
from core.events import EventBus
from core.git_ops import create_snapshot_commit, resolve_dependency_base
from core.policy import PolicyProxy
from core.presets import PromptOptions, build_launch_spec, write_task_prompt
from core.pty_runner import PtyRunner, PtyRunResult, PtyRunSpec
from core.task_logger import append_round_banner, append_task_log
from core.terminal_hub import SessionBinding, TerminalHub
from core.worktree import WorktreeManager
from db.blackboard import BlackboardDB
from models.errors import ErrorCode, HarnessError
from models.requests import TaskPatch
from models.schemas import (
    AgentSlotState,
    AgentStatus,
    CliPresetId,
    OrchestratorConfig,
    TaskSpec,
    TaskStatus,
    WorktreeInfo,
)
from models.ws import TaskUpdatedEvent

TaskExecOutcome = Literal["completed", "failed", "deferred"]


class TaskExecContext(BaseModel):
    model_config = ConfigDict(frozen=True, arbitrary_types_allowed=True)

    db: BlackboardDB
    worktrees: WorktreeManager
    events: EventBus
    hub: TerminalHub
    policy: PolicyProxy
    register_runner: Callable[[str, PtyRunner | None], None]
    update_slot: Callable[[AgentSlotState], Awaitable[None]]


async def _resolve_base_ref(ctx: TaskExecContext, task: TaskSpec) -> str | None:
    if not task.depends_on:
        return None
    by_id = {item.task_id: item for item in await ctx.db.list_tasks()}
    parent_wt_ids = [by_id[d].worktree_id if d in by_id else None for d in task.depends_on]
    return await resolve_dependency_base(ctx.worktrees.repo_root, parent_wt_ids)


async def _defer_task(ctx: TaskExecContext, task: TaskSpec) -> TaskExecOutcome:
    reverted = await ctx.db.update_task(
        task.task_id,
        TaskPatch(
            status=TaskStatus.PENDING,
            assigned_agent_id=None,
            attempt_count=max(0, task.attempt_count - 1),
        ),
    )
    await ctx.events.publish(TaskUpdatedEvent(payload=reverted))
    return "deferred"


async def _emit_slot(
    ctx: TaskExecContext,
    agent_id: str,
    status: AgentStatus,
    meta: tuple[CliPresetId, str | None, str | None, int | None],
) -> None:
    preset_id, task_id, wt_path, pid = meta
    slot = AgentSlotState(
        agent_id=agent_id,
        status=status,
        pid=pid,
        current_task_id=task_id,
        preset_id=preset_id,
        worktree_id=task_id if wt_path else None,
        worktree_path=wt_path,
    )
    await ctx.update_slot(slot)


def _round_succeeded(result: PtyRunResult, has_verify: bool) -> bool:
    if result.timed_out or result.killed or result.main_exit_code != 0:
        return False
    return result.verify_exit_code == 0 if has_verify else True


def _needs_autofix(result: PtyRunResult, round_num: int, auto_fix: bool) -> bool:
    if round_num != 1 or not auto_fix or result.timed_out or result.killed:
        return False
    return result.main_exit_code == 0 and result.verify_exit_code not in (None, 0)


async def _run_round(
    ctx: TaskExecContext,
    slot_task: tuple[str, TaskSpec, WorktreeInfo],
    config: OrchestratorConfig,
    round_state: tuple[int, str | None],
) -> PtyRunResult:
    agent_id, task, wt = slot_task
    round_num, feedback = round_state
    wt_path = Path(wt.worktree_path)
    prompt_file = await write_task_prompt(
        ctx.worktrees.repo_root, task.task_id, task.prompt, feedback
    )
    label = "Auto-Fix" if round_num > 1 else "Initial"
    await append_round_banner(ctx.worktrees.repo_root, task.task_id, round_num, label)
    launch = build_launch_spec(
        config.preset_id,
        agent_id,
        PromptOptions(task_id=task.task_id, prompt_file=prompt_file, custom_cmd=config.custom_cmd),
    )
    runner = PtyRunner()
    ctx.register_runner(agent_id, runner)
    ctx.hub.bind_session(
        SessionBinding(
            agent_id=agent_id,
            workspace_root=ctx.worktrees.repo_root,
            worktree_root=wt_path,
            task_id=task.task_id,
            interactive_guard=config.preset_id == CliPresetId.SHELL,
        ),
        runner,
    )

    async def _on_output(chunk: str) -> None:
        await ctx.hub.publish_output(agent_id, chunk)
        await append_task_log(ctx.worktrees.repo_root, task.task_id, chunk)

    async def _on_verifying() -> None:
        verifying = await ctx.db.update_task(task.task_id, TaskPatch(status=TaskStatus.VERIFYING))
        await ctx.events.publish(TaskUpdatedEvent(payload=verifying))
        await _emit_slot(
            ctx,
            agent_id,
            AgentStatus.VERIFYING,
            (config.preset_id, task.task_id, wt.worktree_path, runner.pid),
        )

    async def _on_spawned(pid: int | None) -> None:
        await _emit_slot(
            ctx,
            agent_id,
            AgentStatus.RUNNING,
            (config.preset_id, task.task_id, wt.worktree_path, pid),
        )

    spec = PtyRunSpec(
        argv=launch.argv,
        cwd=wt_path,
        env=launch.env,
        task_timeout_sec=config.task_timeout_sec,
        verify_cmd=task.verify_cmd,
        verify_timeout_sec=config.verify_timeout_sec,
    )
    try:
        return await runner.run(spec, _on_output, _on_verifying, _on_spawned)
    finally:
        ctx.register_runner(agent_id, None)
        ctx.hub.bind_session(
            SessionBinding(agent_id=agent_id, workspace_root=ctx.worktrees.repo_root), None
        )


async def _finalize_task(
    ctx: TaskExecContext, task: TaskSpec, wt: WorktreeInfo | None, detail: str, ok: bool
) -> TaskExecOutcome:
    if ok and wt is not None:
        msg = f"chore(harness): complete task {task.task_id}"
        await create_snapshot_commit(Path(wt.worktree_path), msg, wt.grafted_paths)
    status = TaskStatus.COMPLETED if ok else TaskStatus.FAILED
    updated = await ctx.db.update_task(
        task.task_id, TaskPatch(status=status, summary_result=detail)
    )
    await ctx.events.publish(TaskUpdatedEvent(payload=updated))
    return "completed" if ok else "failed"


async def _execute_rounds(
    ctx: TaskExecContext,
    agent_id: str,
    active: TaskSpec,
    wt: WorktreeInfo,
    config: OrchestratorConfig,
) -> TaskExecOutcome:
    feedback: str | None = None
    last_result: PtyRunResult | None = None
    has_verify = bool(active.verify_cmd and active.verify_cmd.strip())
    for round_num in range(1, (2 if config.auto_fix else 1) + 1):
        last_result = await _run_round(ctx, (agent_id, active, wt), config, (round_num, feedback))
        if _round_succeeded(last_result, has_verify):
            ok_msg = summarize_output(last_result.verify_output or last_result.main_output)
            return await _finalize_task(ctx, active, wt, ok_msg or "Completed", True)
        if _needs_autofix(last_result, round_num, config.auto_fix):
            feedback = summarize_output(last_result.verify_output or last_result.main_output)
            continue
        break
    fail_msg = summarize_output(
        (last_result.verify_output or last_result.main_output) if last_result else ""
    )
    return await _finalize_task(ctx, active, None, fail_msg or "Task failed", False)


async def execute_claimed_task(
    ctx: TaskExecContext, agent_id: str, task: TaskSpec, config: OrchestratorConfig
) -> TaskExecOutcome:
    settled = False
    try:
        try:
            base_ref = await _resolve_base_ref(ctx, task)
        except HarnessError as exc:
            settled = True
            if exc.code == ErrorCode.CONFLICT:
                return await _defer_task(ctx, task)
            return await _finalize_task(ctx, task, None, exc.message, False)
        wt = await ctx.worktrees.create_worktree(task.task_id, base_ref=base_ref)
        active = await ctx.db.update_task(
            task.task_id,
            TaskPatch(
                worktree_id=wt.worktree_id,
                worktree_path=wt.worktree_path,
                base_commit=wt.base_commit,
            ),
        )
        await ctx.events.publish(TaskUpdatedEvent(payload=active))
        outcome = await _execute_rounds(ctx, agent_id, active, wt, config)
        settled = True
        return outcome
    except BaseException as exc:
        if not settled:
            await asyncio.shield(_finalize_task(ctx, task, None, str(exc) or "Cancelled", False))
        raise
    finally:
        await asyncio.shield(ctx.policy.clear_scope(task_id=task.task_id, agent_id=agent_id))
