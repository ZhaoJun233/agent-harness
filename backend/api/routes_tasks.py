"""任务看板列表、创建、失败重试、安全删除与清洗日志查询路由。"""

from __future__ import annotations

from fastapi import APIRouter, Depends

from api.deps import BoardDep, OrchestratorDep
from api.security import verify_client_header
from models.requests import (
    CreateTaskRequest,
    DeleteTaskResponse,
    RetryTaskRequest,
    TaskLogResponse,
)
from models.schemas import SafeIdStr, TaskSpec

router = APIRouter(
    prefix="/api/workspaces/{ws_id}",
    dependencies=(Depends(verify_client_header),),
)


@router.get("/tasks", response_model=list[TaskSpec])
async def get_tasks(board: BoardDep) -> list[TaskSpec]:
    return await board.list_tasks()


@router.post("/tasks", response_model=TaskSpec)
async def post_task(body: CreateTaskRequest, board: BoardDep) -> TaskSpec:
    return await board.create_task(body)


@router.post("/tasks/{task_id}/retry", response_model=TaskSpec)
async def post_task_retry(
    task_id: SafeIdStr,
    board: BoardDep,
    orchestrator: OrchestratorDep,
    body: RetryTaskRequest | None = None,
) -> TaskSpec:
    return await board.retry_task(
        task_id, body or RetryTaskRequest(), orchestrator.active_worktree_ids
    )


@router.delete("/tasks/{task_id}", response_model=DeleteTaskResponse)
async def delete_task(
    task_id: SafeIdStr, board: BoardDep, orchestrator: OrchestratorDep
) -> DeleteTaskResponse:
    return await board.delete_task(task_id, orchestrator.active_worktree_ids)


@router.get("/tasks/{task_id}/log", response_model=TaskLogResponse)
async def get_task_log(task_id: SafeIdStr, board: BoardDep) -> TaskLogResponse:
    return await board.get_task_log(task_id)
