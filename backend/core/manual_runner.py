"""手动自由终端槽位异步生命周期、安全审批预检与隔离舱启动纯协程。"""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable
from contextlib import suppress
from pathlib import Path

from pydantic import BaseModel, ConfigDict

from core.exec_gate import gate_verify_command, prepare_manual_start
from core.policy import PolicyProxy, PolicySubject
from core.presets import PromptOptions, build_launch_spec
from core.pty_runner import DEFAULT_COLS, DEFAULT_ROWS, PtyRunner, PtyRunResult, PtyRunSpec
from core.pty_stream import await_uninterruptible
from core.terminal_hub import SessionBinding, TerminalHub
from core.worktree import WorktreeManager
from models.requests import StartAgentRequest
from models.schemas import AgentSlotState, AgentStatus, CliPresetId


class ManualSlotContext(BaseModel):
    model_config = ConfigDict(frozen=True, arbitrary_types_allowed=True)

    worktrees: WorktreeManager
    hub: TerminalHub
    policy: PolicyProxy
    api_port: int
    register_runner: Callable[[str, PtyRunner | None, PtyRunner | None], None]
    emit_slot: Callable[[AgentSlotState], Awaitable[None]]
    workspace_id: str | None = None


def _manual_succeeded(res: PtyRunResult, has_verify: bool) -> bool:
    if res.timed_out or res.killed or res.verify_denied or res.main_exit_code != 0:
        return False
    return res.verify_exit_code == 0 if has_verify else True


async def _prepare_manual_cwd(
    ctx: ManualSlotContext, agent_id: str, req: StartAgentRequest
) -> tuple[Path, str | None, str | None, bool]:
    if not req.use_worktree:
        return ctx.worktrees.repo_root, None, None, False
    existing_wt = ctx.worktrees.repo_root / ".harness" / "worktrees" / agent_id
    if await asyncio.to_thread(existing_wt.is_dir):
        cwd, wt_id, wt_path, created_new = existing_wt, agent_id, str(existing_wt), False
    else:
        wt_info = await ctx.worktrees.create_worktree(agent_id)
        cwd, wt_id, wt_path, created_new = (
            Path(wt_info.worktree_path),
            wt_info.worktree_id,
            wt_info.worktree_path,
            True,
        )
    await ctx.emit_slot(
        AgentSlotState(
            agent_id=agent_id,
            status=AgentStatus.RUNNING,
            preset_id=req.preset_id,
            worktree_id=wt_id,
            worktree_path=wt_path,
        )
    )
    return cwd, wt_id, wt_path, created_new


async def _rollback_unspawned_wt(
    ctx: ManualSlotContext, created_wt_id: str | None, spawned: bool, preset: CliPresetId
) -> None:
    if created_wt_id and not spawned:
        # Keep the worker's slot reserved, but release its path before guarded teardown.
        await ctx.emit_slot(
            AgentSlotState(agent_id=created_wt_id, status=AgentStatus.RUNNING, preset_id=preset)
        )
        with suppress(Exception):
            await await_uninterruptible(ctx.worktrees.remove_worktree(created_wt_id))


async def run_manual_slot(
    ctx: ManualSlotContext,
    agent_id: str,
    req: StartAgentRequest,
    approval_id: str | None = None,
) -> None:
    runner = PtyRunner()
    created_wt_id: str | None = None
    spawned = False
    try:
        if approval_id is not None:
            decision = await ctx.policy.wait_for_approval(approval_id)
            if not decision.approved:
                await ctx.emit_slot(
                    AgentSlotState(
                        agent_id=agent_id,
                        status=AgentStatus.STOPPED,
                        preset_id=req.preset_id,
                        last_error="Manual command start denied",
                    )
                )
                return
        cwd, wt_id, wt_path, created_new = await _prepare_manual_cwd(ctx, agent_id, req)
        if created_new:
            created_wt_id = wt_id
        launch = await asyncio.to_thread(
            build_launch_spec,
            req.preset_id,
            agent_id,
            PromptOptions(custom_cmd=req.custom_cmd, workspace_id=ctx.workspace_id),
            ctx.api_port,
        )
        ctx.register_runner(agent_id, runner, None)
        dims = ctx.hub.bind_session(
            SessionBinding(
                agent_id=agent_id,
                workspace_root=ctx.worktrees.repo_root,
                worktree_root=cwd if req.use_worktree else None,
                task_id=None,
                interactive_guard=req.preset_id == CliPresetId.SHELL,
            ),
            runner,
        )

        async def _on_out(chunk: str) -> None:
            await ctx.hub.publish_output(agent_id, chunk)

        async def _on_verifying() -> bool:
            subject = PolicySubject(
                agent_id=agent_id,
                task_id=None,
                workspace_root=ctx.worktrees.repo_root,
                worktree_root=cwd if req.use_worktree else None,
            )
            if not await gate_verify_command(ctx.policy, subject, req.verify_cmd, cwd, _on_out):
                return False
            await ctx.emit_slot(
                AgentSlotState(
                    agent_id=agent_id,
                    status=AgentStatus.VERIFYING,
                    pid=runner.pid,
                    preset_id=req.preset_id,
                    worktree_id=wt_id,
                    worktree_path=wt_path,
                )
            )
            return True

        async def _on_spawn(pid: int | None) -> None:
            nonlocal spawned
            spawned = True
            await ctx.emit_slot(
                AgentSlotState(
                    agent_id=agent_id,
                    status=AgentStatus.RUNNING,
                    pid=pid,
                    preset_id=req.preset_id,
                    worktree_id=wt_id,
                    worktree_path=wt_path,
                )
            )

        res = await runner.run(
            PtyRunSpec(
                argv=launch.argv,
                cwd=cwd,
                env=launch.env,
                verify_cmd=req.verify_cmd,
                dims=dims or (DEFAULT_ROWS, DEFAULT_COLS),
            ),
            _on_out,
            on_verifying=_on_verifying,
            on_spawned=_on_spawn,
        )
        has_verify = bool(req.verify_cmd and req.verify_cmd.strip())
        end_status = AgentStatus.IDLE if _manual_succeeded(res, has_verify) else AgentStatus.FAILED
        await ctx.emit_slot(
            AgentSlotState(
                agent_id=agent_id,
                status=end_status,
                preset_id=req.preset_id,
                worktree_id=wt_id,
                worktree_path=wt_path,
            )
        )
    except asyncio.CancelledError:
        await _rollback_unspawned_wt(ctx, created_wt_id, spawned, req.preset_id)
        await ctx.emit_slot(
            AgentSlotState(agent_id=agent_id, status=AgentStatus.STOPPED, preset_id=req.preset_id)
        )
    except Exception as exc:
        await _rollback_unspawned_wt(ctx, created_wt_id, spawned, req.preset_id)
        await ctx.emit_slot(
            AgentSlotState(
                agent_id=agent_id,
                status=AgentStatus.FAILED,
                preset_id=req.preset_id,
                last_error=str(exc),
            )
        )
    finally:
        await asyncio.shield(ctx.policy.clear_scope(agent_id=agent_id))
        ctx.register_runner(agent_id, None, runner)
        ctx.hub.bind_session(
            SessionBinding(agent_id=agent_id, workspace_root=ctx.worktrees.repo_root), None, runner
        )


def make_manual_ctx(
    deps: tuple[WorktreeManager, TerminalHub, PolicyProxy, int, str | None],
    register_runner: Callable[[str, PtyRunner | None, PtyRunner | None], None],
    emit_slot: Callable[[AgentSlotState], Awaitable[None]],
) -> ManualSlotContext:
    worktrees, hub, policy, api_port, workspace_id = deps
    return ManualSlotContext(
        worktrees=worktrees,
        hub=hub,
        policy=policy,
        api_port=api_port,
        register_runner=register_runner,
        emit_slot=emit_slot,
        workspace_id=workspace_id,
    )


async def prepare_and_spawn_manual(
    ctx: ManualSlotContext,
    agent_id: str,
    req: StartAgentRequest,
    worker_tasks: dict[str, asyncio.Task[None]],
) -> AgentSlotState:
    approval_id, init_status = await prepare_manual_start(
        ctx.policy, ctx.worktrees.repo_root, agent_id, req
    )
    slot = AgentSlotState(agent_id=agent_id, status=init_status, preset_id=req.preset_id)
    try:
        await ctx.emit_slot(slot)
        worker_tasks[agent_id] = asyncio.create_task(
            run_manual_slot(ctx, agent_id, req, approval_id)
        )
    except BaseException:
        if approval_id is not None:
            await asyncio.shield(ctx.policy.clear_scope(agent_id=agent_id))
        raise
    return slot
