"""Blackboard SQLite 表结构常量、行映射与局部 Patch 构造纯函数。"""

from __future__ import annotations

import aiosqlite
from pydantic import TypeAdapter

from models.design_assets import DesignAssets
from models.errors import ErrorCode, HarnessError
from models.requests import TaskPatch
from models.schemas import TaskSpec, TaskStatus

DEPS_ADAPTER = TypeAdapter(tuple[str, ...])

SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS tasks (
    task_id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    prompt TEXT NOT NULL,
    design_assets TEXT,
    verify_cmd TEXT,
    depends_on TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL DEFAULT 'PENDING',
    assigned_agent_id TEXT,
    worktree_id TEXT,
    worktree_path TEXT,
    base_commit TEXT,
    snapshot_commit TEXT,
    attempt_count INTEGER NOT NULL DEFAULT 0,
    summary_result TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
"""
INSERT_SQL = (
    "INSERT INTO tasks (task_id, title, prompt, verify_cmd, depends_on, status, "
    "created_at, updated_at, design_assets) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?);"
)
DEPENDENT_CHECK_SQL = (
    "SELECT c.task_id FROM tasks AS c WHERE c.status != 'COMPLETED' "
    "AND EXISTS (SELECT 1 FROM json_each(c.depends_on) AS dep WHERE dep.value = ?) LIMIT 1;"
)
PATCHABLE_COLUMNS = frozenset(TaskPatch.model_fields)
NON_NULLABLE_COLUMNS = frozenset({"title", "prompt", "status", "attempt_count"})
ACTIVE_STATUSES = frozenset({TaskStatus.RUNNING, TaskStatus.WAITING_APPROVAL, TaskStatus.VERIFYING})


def _opt_str(value: object) -> str | None:
    return str(value) if value is not None else None


def row_to_task(row: aiosqlite.Row) -> TaskSpec:
    deps = DEPS_ADAPTER.validate_json(str(row["depends_on"]))
    return TaskSpec(
        task_id=str(row["task_id"]),
        title=str(row["title"]),
        prompt=str(row["prompt"]),
        design_assets=DesignAssets.model_validate_json(row["design_assets"])
        if row["design_assets"]
        else None,
        verify_cmd=_opt_str(row["verify_cmd"]),
        depends_on=deps,
        status=TaskStatus(str(row["status"])),
        assigned_agent_id=_opt_str(row["assigned_agent_id"]),
        worktree_id=_opt_str(row["worktree_id"]),
        worktree_path=_opt_str(row["worktree_path"]),
        base_commit=_opt_str(row["base_commit"]),
        snapshot_commit=_opt_str(row["snapshot_commit"]),
        attempt_count=int(row["attempt_count"]),
        summary_result=_opt_str(row["summary_result"]),
        created_at=str(row["created_at"]),
        updated_at=str(row["updated_at"]),
    )


def build_patch_sql(patch: TaskPatch) -> tuple[list[str], list[str | int | None]]:
    assignments: list[str] = []
    values: list[str | int | None] = []
    for field_name in patch.model_fields_set:
        if field_name not in PATCHABLE_COLUMNS:
            continue
        raw_val = getattr(patch, field_name)
        if field_name in NON_NULLABLE_COLUMNS and raw_val is None:
            raise HarnessError(ErrorCode.VALIDATION_ERROR, f"Field '{field_name}' cannot be null")
        assignments.append(f"{field_name} = ?")
        values.append(raw_val.value if isinstance(raw_val, TaskStatus) else raw_val)
    return assignments, values
