"""Agent 槽位管理、全局编排启停、审批决议与外部 CLI Hook 断连感知策略路由。"""

from __future__ import annotations

import asyncio
from contextlib import suppress
from pathlib import Path

from fastapi import APIRouter, Depends, Request

from api.deps import OrchestratorDep, PolicyDep, WorktreeDep
from api.security import verify_client_header
from core.policy import PolicySubject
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
from models.schemas import AgentIdStr, AgentSlotState, ApprovalRequest, RiskLevel, SafeIdStr

DISCONNECT_POLL_SEC = 0.25
router = APIRouter(prefix="/api", dependencies=(Depends(verify_client_header),))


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
    request: Request, policy: PolicyDep, request_id: str
) -> ApprovalRequest | None:
    wait_task = asyncio.create_task(policy.wait_for_approval(request_id))
    try:
        while not wait_task.done():
            if await request.is_disconnected():
                wait_task.cancel()
                with suppress(asyncio.CancelledError):
                    await wait_task
                return None
            await asyncio.sleep(DISCONNECT_POLL_SEC)
        return await wait_task
    finally:
        if not wait_task.done():
            wait_task.cancel()
            with suppress(asyncio.CancelledError):
                await wait_task


def _resolve_active_wt_root(
    body: PolicyCheckRequest, repo_root: Path, orchestrator: OrchestratorDep
) -> Path | None:
    if body.task_id:
        return repo_root / ".harness" / "worktrees" / body.task_id
    for slot in orchestrator.snapshot().agents:
        if slot.agent_id == body.agent_id and slot.worktree_path:
            return Path(slot.worktree_path)
    return None


@router.post("/policy/check", response_model=PolicyCheckResponse)
async def post_policy_check(
    body: PolicyCheckRequest,
    request: Request,
    policy: PolicyDep,
    worktrees: WorktreeDep,
    orchestrator: OrchestratorDep,
) -> PolicyCheckResponse:
    wt_root = _resolve_active_wt_root(body, worktrees.repo_root, orchestrator)
    subject = PolicySubject(
        agent_id=body.agent_id,
        task_id=body.task_id,
        workspace_root=worktrees.repo_root,
        worktree_root=wt_root,
    )
    decision, pending = await policy.evaluate(subject, body.command, Path(body.cwd))
    if decision.risk_level == RiskLevel.SAFE:
        return PolicyCheckResponse(risk_level=RiskLevel.SAFE, allowed=True, reason=decision.reason)
    if decision.risk_level == RiskLevel.BLOCKED or pending is None:
        return PolicyCheckResponse(
            risk_level=RiskLevel.BLOCKED, allowed=False, reason=decision.reason
        )
    resolved = await _wait_with_disconnect(request, policy, pending.request_id)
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
