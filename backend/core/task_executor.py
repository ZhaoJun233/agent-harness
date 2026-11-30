"""单任务隔离舱执行、前置依赖接力校验、Verify-on-Stop 与单次 1 轮回炉执行器。"""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable
from pathlib import Path
from typing import Literal

from pydantic import BaseModel, ConfigDict

from core.events import EventPublisher
from core.exec_gate import (
    defer_claimed_task,
    gate_custom_command,
    gate_verify_command,
    needs_autofix,
    resolve_task_base_ref,
    round_succeeded,
)
from core.git_ops import create_snapshot_commit
from core.policy import PolicyProxy, PolicySubject
from core.presets import PromptOptions, build_launch_spec, write_task_prompt
from core.pty_runner import DEFAULT_COLS, DEFAULT_ROWS, PtyRunner, PtyRunResult, PtyRunSpec
from core.slot_registry import emit_task_slot, summarize_async
from core.task_design_assets import materialize_design_assets
from core.task_logger import append_round_banner, append_task_log
from core.terminal_hub import SessionBinding, TerminalHub
from core.worktree import WorktreeManager
from core.worktree_create import await_uninterruptible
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
    events: EventPublisher
    hub: TerminalHub
    policy: PolicyProxy
    api_port: int
    register_runner: Callable[[str, PtyRunner | None, PtyRunner | None], None]
    update_slot: Callable[[AgentSlotState], Awaitable[None]]
    workspace_id: str | None = None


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
    opts = PromptOptions(
        task_id=task.task_id,
        prompt_file=prompt_file,
        custom_cmd=config.custom_cmd,
        workspace_id=ctx.workspace_id,
    )
    launch = await asyncio.to_thread(
        build_launch_spec, config.preset_id, agent_id, opts, ctx.api_port
    )
    runner = PtyRunner()
    ctx.register_runner(agent_id, runner, None)
    dims = ctx.hub.bind_session(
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

    subject = PolicySubject(
        agent_id=agent_id,
        task_id=task.task_id,
        workspace_root=ctx.worktrees.repo_root,
        worktree_root=wt_path,
    )

    async def _on_verifying() -> bool:
        if not await gate_verify_command(ctx.policy, subject, task.verify_cmd, wt_path, _on_output):
            return False
        verifying = await ctx.db.update_task(task.task_id, TaskPatch(status=TaskStatus.VERIFYING))
        await ctx.events.publish(TaskUpdatedEvent(payload=verifying))
        meta = (config.preset_id, task.task_id, wt.worktree_path, runner.pid)
        await emit_task_slot(ctx.update_slot, agent_id, AgentStatus.VERIFYING, meta)
        return True

    async def _on_spawned(pid: int | None) -> None:
        if round_num > 1:
            resumed = await ctx.db.update_task(task.task_id, TaskPatch(status=TaskStatus.RUNNING))
            await ctx.events.publish(TaskUpdatedEvent(payload=resumed))
        meta = (config.preset_id, task.task_id, wt.worktree_path, pid)
        await emit_task_slot(ctx.update_slot, agent_id, AgentStatus.RUNNING, meta)

    if config.preset_id == CliPresetId.CUSTOM:
        allowed, reason = await gate_custom_command(
            ctx.policy, subject, config.custom_cmd, wt_path, _on_output
        )
        if not allowed:
            return PtyRunResult(main_exit_code=126, main_output=reason)

    spec = PtyRunSpec(
        argv=launch.argv,
        cwd=wt_path,
        env=launch.env,
        task_timeout_sec=config.task_timeout_sec,
        verify_cmd=task.verify_cmd,
        verify_timeout_sec=config.verify_timeout_sec,
        dims=dims or (DEFAULT_ROWS, DEFAULT_COLS),
    )
    try:
        return await runner.run(spec, _on_output, _on_verifying, _on_spawned)
    finally:
        ctx.register_runner(agent_id, None, runner)
        ctx.hub.bind_session(
            SessionBinding(agent_id=agent_id, workspace_root=ctx.worktrees.repo_root), None, runner
        )


async def _finalize_task(
    ctx: TaskExecContext, task: TaskSpec, wt: WorktreeInfo | None, detail: str, ok: bool
) -> TaskExecOutcome:
    snap_sha: str | None = None
    if ok and wt is not None:
        msg = f"chore(harness): complete task {task.task_id}"
        async with ctx.worktrees.repo_lock:
            snap_sha = await create_snapshot_commit(Path(wt.worktree_path), msg, wt.grafted_paths)
    patch = TaskPatch(
        status=TaskStatus.COMPLETED if ok else TaskStatus.FAILED,
        snapshot_commit=snap_sha if ok else None,
        summary_result=detail,
    )
    updated = await ctx.db.update_task(task.task_id, patch)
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
        if round_succeeded(last_result, has_verify):
            ok_msg = await summarize_async(last_result.verify_output or last_result.main_output)
            return await _finalize_task(ctx, active, wt, ok_msg or "Completed", True)
        if needs_autofix(last_result, round_num, config.auto_fix):
            feedback = await summarize_async(last_result.verify_output or last_result.main_output)
            continue
        break
    fail_raw = (last_result.verify_output or last_result.main_output) if last_result else ""
    fail_msg = await summarize_async(fail_raw)
    return await _finalize_task(ctx, active, None, fail_msg or "Task failed", False)


async def _resolve_base_or_outcome(
    ctx: TaskExecContext, task: TaskSpec
) -> tuple[str | None, TaskExecOutcome | None]:
    try:
        base_ref = await resolve_task_base_ref(ctx.db, ctx.worktrees.repo_root, task.depends_on)
        return base_ref, None
    except HarnessError as exc:
        outcome = (
            await defer_claimed_task(ctx.db, ctx.events, task)
            if exc.code == ErrorCode.CONFLICT
            else await _finalize_task(ctx, task, None, exc.message, False)
        )
        return None, outcome


async def execute_claimed_task(
    ctx: TaskExecContext, agent_id: str, task: TaskSpec, config: OrchestratorConfig
) -> TaskExecOutcome:
    wt: WorktreeInfo | None = None
    wt_persisted = False
    try:
        base_ref, early = await _resolve_base_or_outcome(ctx, task)
        if early is not None:
            return early
        with ctx.worktrees.access.preparing(task.task_id):
            wt = await ctx.worktrees.create_worktree(task.task_id, base_ref=base_ref)
            if assets := task.design_assets:
                copy = asyncio.to_thread(
                    materialize_design_assets,
                    ctx.worktrees.repo_root,
                    Path(wt.worktree_path),
                    assets,
                )
                await await_uninterruptible(copy)
            patch = TaskPatch(
                worktree_id=wt.worktree_id,
                worktree_path=wt.worktree_path,
                base_commit=wt.base_commit,
            )
            active = await ctx.db.update_task(task.task_id, patch)
            wt_persisted = True
        await ctx.events.publish(TaskUpdatedEvent(payload=active))
        meta = (config.preset_id, task.task_id, wt.worktree_path, None)
        await emit_task_slot(ctx.update_slot, agent_id, AgentStatus.RUNNING, meta)
        return await _execute_rounds(ctx, agent_id, active, wt, config)
    except BaseException as exc:
        detail = str(exc) or "Cancelled"
        try:
            if wt is not None and not wt_persisted:
                ok = await await_uninterruptible(ctx.worktrees.remove_worktree(wt.worktree_id))
                detail += "" if ok else "; rollback blocked by unmanaged branch"
        except Exception as rb_exc:
            detail = f"{detail}; rollback cleanup pending: {rb_exc}"
        finally:
            await await_uninterruptible(_finalize_task(ctx, task, None, detail, False))
        raise
    finally:
        await await_uninterruptible(ctx.policy.clear_scope(task_id=task.task_id, agent_id=agent_id))
