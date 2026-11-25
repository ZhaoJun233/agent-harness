"""手动自由终端槽位异步生命周期、安全审批预检与隔离舱启动纯协程。"""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable
from pathlib import Path

from pydantic import BaseModel, ConfigDict

from core.policy import PolicyProxy
from core.presets import PromptOptions, build_launch_spec
from core.pty_runner import PtyRunner, PtyRunSpec
from core.terminal_hub import SessionBinding, TerminalHub
from core.worktree import WorktreeManager
from models.requests import StartAgentRequest
from models.schemas import AgentSlotState, AgentStatus, CliPresetId


class ManualSlotContext(BaseModel):
    model_config = ConfigDict(frozen=True, arbitrary_types_allowed=True)

    worktrees: WorktreeManager
    hub: TerminalHub
    policy: PolicyProxy
    register_runner: Callable[[str, PtyRunner | None], None]
    emit_slot: Callable[[AgentSlotState], Awaitable[None]]


async def run_manual_slot(
    ctx: ManualSlotContext,
    agent_id: str,
    req: StartAgentRequest,
    approval_id: str | None = None,
) -> None:
    runner = PtyRunner()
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
        cwd = ctx.worktrees.repo_root
        wt_id: str | None = None
        wt_path: str | None = None
        if req.use_worktree:
            existing_wt = ctx.worktrees.repo_root / ".harness" / "worktrees" / agent_id
            if await asyncio.to_thread(existing_wt.is_dir):
                cwd = existing_wt
                wt_id = agent_id
                wt_path = str(existing_wt)
            else:
                wt_info = await ctx.worktrees.create_worktree(agent_id)
                cwd = Path(wt_info.worktree_path)
                wt_id = wt_info.worktree_id
                wt_path = wt_info.worktree_path
        launch = build_launch_spec(
            req.preset_id, agent_id, PromptOptions(custom_cmd=req.custom_cmd)
        )
        ctx.register_runner(agent_id, runner)
        ctx.hub.bind_session(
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

        async def _on_spawn(pid: int | None) -> None:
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
            PtyRunSpec(argv=launch.argv, cwd=cwd, env=launch.env, verify_cmd=req.verify_cmd),
            _on_out,
            on_spawned=_on_spawn,
        )
        end_status = AgentStatus.IDLE if res.main_exit_code == 0 else AgentStatus.FAILED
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
        await ctx.emit_slot(
            AgentSlotState(agent_id=agent_id, status=AgentStatus.STOPPED, preset_id=req.preset_id)
        )
    except Exception as exc:
        await ctx.emit_slot(
            AgentSlotState(
                agent_id=agent_id,
                status=AgentStatus.FAILED,
                preset_id=req.preset_id,
                last_error=str(exc),
            )
        )
    finally:
        ctx.register_runner(agent_id, None)
        ctx.hub.bind_session(
            SessionBinding(agent_id=agent_id, workspace_root=ctx.worktrees.repo_root), None
        )
