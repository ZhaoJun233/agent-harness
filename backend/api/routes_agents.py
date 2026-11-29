"""Agent 槽位管理、全局编排启停、审批决议与外部 CLI Hook 断连感知策略路由。"""

from __future__ import annotations

import asyncio
from contextlib import suppress
from pathlib import Path

from fastapi import APIRouter, Depends, Request

from api.deps import OrchestratorDep, PolicyDep, RegistryDep
from api.security import verify_client_header, verify_hook_client_header
from core.policy import PolicyProxy, PolicySubject
from core.workspace_registry import resolve_hook_session
from models.errors import HTTP_FORBIDDEN, ErrorCode, HarnessError
from models.requests import (
    AgentsSnapshotResponse,
    KillAgentResponse,
    OrchestratorStateResponse,
    PolicyCheckRequest,
    PolicyCheckResponse,
    ResolveApprovalRequest,
    StartAgentRequest,
    StartOrchestratorRequest,
)
from models.schemas import (
    AgentIdStr,
    AgentSlotState,
    AgentStatus,
    ApprovalRequest,
    RiskLevel,
    SafeIdStr,
)

DISCONNECT_POLL_SEC = 0.25
router = APIRouter(
    prefix="/api/workspaces/{ws_id}",
    dependencies=(Depends(verify_client_header),),
)
hook_router = APIRouter(prefix="/api", dependencies=(Depends(verify_hook_client_header),))


@router.get("/agents", response_model=AgentsSnapshotResponse)
async def get_agents(orchestrator: OrchestratorDep) -> AgentsSnapshotResponse:
    return orchestrator.snapshot()


@router.post("/agents/{agent_id}/start", response_model=AgentSlotState)
async def post_agent_start(
    agent_id: AgentIdStr,
    orchestrator: OrchestratorDep,
    body: StartAgentRequest | None = None,
) -> AgentSlotState:
    return await orchestrator.start_manual_agent(agent_id, body or StartAgentRequest())


@router.post("/agents/{agent_id}/kill", response_model=KillAgentResponse)
async def post_agent_kill(agent_id: AgentIdStr, orchestrator: OrchestratorDep) -> KillAgentResponse:
    return await orchestrator.kill_agent(agent_id)


@router.post("/orchestrator/start", response_model=OrchestratorStateResponse)
async def post_orchestrator_start(
    orchestrator: OrchestratorDep,
    body: StartOrchestratorRequest | None = None,
) -> OrchestratorStateResponse:
    return await orchestrator.start_orchestrator(body or StartOrchestratorRequest())


@router.post("/orchestrator/stop", response_model=OrchestratorStateResponse)
async def post_orchestrator_stop(orchestrator: OrchestratorDep) -> OrchestratorStateResponse:
    return await orchestrator.stop_orchestrator()


@router.get("/approvals", response_model=list[ApprovalRequest])
async def get_approvals(policy: PolicyDep) -> list[ApprovalRequest]:
    return policy.list_pending()


@router.post("/approvals/{request_id}", response_model=ApprovalRequest)
async def post_approval_resolve(
    request_id: SafeIdStr, body: ResolveApprovalRequest, policy: PolicyDep
) -> ApprovalRequest:
    return await policy.resolve_approval(request_id, body)


async def _wait_with_disconnect(
    request: Request, policy: PolicyProxy, request_id: str
) -> ApprovalRequest | None:
    wait_task = asyncio.create_task(policy.wait_for_approval(request_id))
    try:
        while not wait_task.done():
            if await request.is_disconnected():
                wait_task.cancel()
                with suppress(asyncio.CancelledError, TimeoutError):
                    await wait_task
                return None
            await asyncio.sleep(DISCONNECT_POLL_SEC)
        return await wait_task
    except TimeoutError:
        return None
    finally:
        if not wait_task.done():
            wait_task.cancel()
            with suppress(asyncio.CancelledError, TimeoutError):
                await wait_task


def _resolve_active_wt_root(
    body: PolicyCheckRequest, repo_root: Path, slots: tuple[AgentSlotState, ...]
) -> tuple[Path | None, str | None]:
    resolved_task_id = body.task_id
    wt_root: Path | None = None
    for slot in slots:
        if slot.agent_id != body.agent_id:
            continue
        if slot.status != AgentStatus.IDLE or resolved_task_id is None:
            resolved_task_id = slot.current_task_id
        if slot.worktree_path:
            wt_root = Path(slot.worktree_path)
        break
    if resolved_task_id and any(
        s.agent_id != body.agent_id
        and s.status != AgentStatus.IDLE
        and s.current_task_id == resolved_task_id
        for s in slots
    ):
        resolved_task_id = None
    if wt_root is None and resolved_task_id:
        wt_root = repo_root / ".harness" / "worktrees" / resolved_task_id
    if wt_root is None:
        with suppress(OSError, ValueError, RuntimeError):
            wt_base = (repo_root / ".harness" / "worktrees").resolve()
            cwd_resolved = Path(body.cwd).resolve()
            if cwd_resolved.is_relative_to(wt_base) and cwd_resolved != wt_base:
                wt_root = wt_base / cwd_resolved.relative_to(wt_base).parts[0]
    return wt_root, resolved_task_id


@hook_router.post("/policy/check", response_model=PolicyCheckResponse)
async def post_policy_check(
    body: PolicyCheckRequest,
    request: Request,
    registry: RegistryDep,
) -> PolicyCheckResponse:
    session = resolve_hook_session(registry, body.workspace_id)
    if session is None:
        raise HarnessError(ErrorCode.FORBIDDEN, "Unknown or inactive workspace", HTTP_FORBIDDEN)
    async with session.drain_gate.track():
        slots = session.orchestrator.snapshot().agents
        if not any(slot.agent_id == body.agent_id for slot in slots):
            raise HarnessError(
                ErrorCode.FORBIDDEN, f"Unknown agent slot: '{body.agent_id}'", HTTP_FORBIDDEN
            )
        repo_root = session.worktree.repo_root
        wt_root, resolved_task_id = await asyncio.to_thread(
            _resolve_active_wt_root, body, repo_root, slots
        )
        subject = PolicySubject(
            agent_id=body.agent_id,
            task_id=resolved_task_id,
            workspace_root=repo_root,
            worktree_root=wt_root,
        )
        decision, pending = await session.policy.evaluate(subject, body.command, Path(body.cwd))
    if decision.risk_level == RiskLevel.SAFE:
        return PolicyCheckResponse(risk_level=RiskLevel.SAFE, allowed=True, reason=decision.reason)
    if decision.risk_level == RiskLevel.BLOCKED or pending is None:
        return PolicyCheckResponse(
            risk_level=RiskLevel.BLOCKED, allowed=False, reason=decision.reason
        )
    resolved = await _wait_with_disconnect(request, session.policy, pending.request_id)
    if resolved is None:
        return PolicyCheckResponse(
            risk_level=RiskLevel.REQUIRES_APPROVAL,
            allowed=False,
            reason="Policy check client disconnected; pending approval cancelled",
        )
    return PolicyCheckResponse(
        risk_level=RiskLevel.REQUIRES_APPROVAL,
        allowed=bool(resolved.approved),
        reason=decision.reason,
    )
