"""基于 aiosqlite WAL 的多 Agent 并发任务看板与原子抢单存储实现。"""

from __future__ import annotations

import asyncio
import json
from collections.abc import AsyncGenerator, Sequence
from contextlib import asynccontextmanager, suppress
from datetime import UTC, datetime
from pathlib import Path
from uuid import uuid4

import aiosqlite

from db.schema import (
    ACTIVE_STATUSES as ACTIVE_STATUSES,
)
from db.schema import (
    DEPENDENT_CHECK_SQL,
    INSERT_SQL,
    SCHEMA_SQL,
    build_patch_sql,
    row_to_task,
)
from models.errors import HTTP_CONFLICT, HTTP_NOT_FOUND, ErrorCode, HarnessError
from models.requests import CreateTaskRequest, TaskPatch
from models.schemas import TaskSpec, TaskStatus


def _utc_now() -> str:
    return datetime.now(UTC).isoformat()


class BlackboardDB:
    def __init__(self, db_path: Path) -> None:
        self._db_path = db_path
        self._conn: aiosqlite.Connection | None = None
        self._lock = asyncio.Lock()

    async def __aenter__(self) -> BlackboardDB:
        await asyncio.to_thread(self._db_path.parent.mkdir, parents=True, exist_ok=True)
        # isolation_level=None 关闭隐式事务，配合单实例 asyncio.Lock 隔离同连接读写与显式事务
        conn = await aiosqlite.connect(str(self._db_path), isolation_level=None)
        try:
            conn.row_factory = aiosqlite.Row
            await conn.execute("PRAGMA journal_mode=WAL;")
            await conn.execute("PRAGMA busy_timeout=5000;")
            await conn.execute("PRAGMA synchronous=NORMAL;")
            await conn.execute(SCHEMA_SQL)
            async with conn.execute("PRAGMA table_info(tasks);") as cursor:
                cols = {str(r["name"]) for r in await cursor.fetchall()}
            if "snapshot_commit" not in cols:
                await conn.execute("ALTER TABLE tasks ADD COLUMN snapshot_commit TEXT;")
            if "design_assets" not in cols:
                await conn.execute("ALTER TABLE tasks ADD COLUMN design_assets TEXT;")
        except BaseException:
            await asyncio.shield(conn.close())
            raise
        self._conn = conn
        return self

    async def __aexit__(self, exc_type: object, exc: object, tb: object) -> None:
        async with self._lock:
            if self._conn is not None:
                conn = self._conn
                self._conn = None
                await asyncio.shield(conn.close())

    def _require_conn(self) -> aiosqlite.Connection:
        if self._conn is None:
            raise RuntimeError("BlackboardDB connection is not initialized")
        return self._conn

    @asynccontextmanager
    async def _immediate_tx(self) -> AsyncGenerator[aiosqlite.Connection, None]:
        async with self._lock:
            conn = self._require_conn()
            try:
                await conn.execute("BEGIN IMMEDIATE;")
                yield conn
                await conn.execute("COMMIT;")
            except BaseException:
                with suppress(BaseException):
                    await asyncio.shield(conn.rollback())
                raise

    async def _fetch_task(self, conn: aiosqlite.Connection, task_id: str) -> TaskSpec | None:
        async with conn.execute("SELECT * FROM tasks WHERE task_id = ?;", (task_id,)) as cursor:
            row = await cursor.fetchone()
        return row_to_task(row) if row is not None else None

    async def _require_task(self, conn: aiosqlite.Connection, task_id: str) -> TaskSpec:
        task = await self._fetch_task(conn, task_id)
        if task is None:
            raise HarnessError(ErrorCode.NOT_FOUND, f"Task not found: {task_id}", HTTP_NOT_FOUND)
        return task

    async def create_task(self, req: CreateTaskRequest) -> TaskSpec:
        deps = tuple(dict.fromkeys(req.depends_on))
        task_id = uuid4().hex[:12]
        async with self._immediate_tx() as conn:
            for dep_id in deps:
                if await self._fetch_task(conn, dep_id) is None:
                    raise HarnessError(
                        ErrorCode.VALIDATION_ERROR, f"Dependency task not found: {dep_id}"
                    )
            now = _utc_now()
            params = (
                task_id,
                req.title,
                req.prompt,
                req.verify_cmd,
                json.dumps(deps),
                TaskStatus.PENDING.value,
                now,
                now,
                req.design_assets.model_dump_json() if req.design_assets else None,
            )
            await conn.execute(INSERT_SQL, params)
            return await self._require_task(conn, task_id)

    async def list_tasks(self) -> list[TaskSpec]:
        async with self._lock:
            conn = self._require_conn()
            async with conn.execute(
                "SELECT * FROM tasks ORDER BY created_at ASC, rowid ASC;"
            ) as cursor:
                rows = await cursor.fetchall()
            return [row_to_task(row) for row in rows]

    async def claim_next_task(
        self, agent_id: str, skip_task_ids: Sequence[str] = ()
    ) -> TaskSpec | None:
        skip_sql = f"AND t.task_id NOT IN ({','.join('?' for _ in skip_task_ids)})"
        query = (
            "SELECT * FROM tasks AS t WHERE t.status = 'PENDING' "
            f"{skip_sql if skip_task_ids else ''} "
            "AND NOT EXISTS (SELECT 1 FROM json_each(t.depends_on) AS dep "
            "LEFT JOIN tasks AS p ON p.task_id = dep.value "
            "WHERE p.task_id IS NULL OR p.status != 'COMPLETED') "
            "ORDER BY t.created_at ASC, t.rowid ASC LIMIT 1;"
        )
        params = list(skip_task_ids)
        async with self._lock:
            conn = self._require_conn()
            async with conn.execute(query, params) as cursor:
                if await cursor.fetchone() is None:
                    return None
        async with self._immediate_tx() as conn:
            async with conn.execute(query, params) as cursor:
                row = await cursor.fetchone()
            if row is None:
                return None
            target_id = str(row["task_id"])
            await conn.execute(
                "UPDATE tasks SET status = ?, assigned_agent_id = ?, "
                "attempt_count = attempt_count + 1, updated_at = ? WHERE task_id = ?;",
                (TaskStatus.RUNNING.value, agent_id, _utc_now(), target_id),
            )
            return await self._require_task(conn, target_id)

    async def update_task(
        self,
        task_id: str,
        patch: TaskPatch,
        expected_status: TaskStatus | None = None,
    ) -> TaskSpec:
        assignments, values = build_patch_sql(patch)
        async with self._immediate_tx() as conn:
            existing = await self._require_task(conn, task_id)
            if expected_status is not None and existing.status != expected_status:
                raise HarnessError(
                    ErrorCode.CONFLICT,
                    f"Task {task_id} status mismatch: expected {expected_status}, "
                    f"got {existing.status}",
                    HTTP_CONFLICT,
                )
            sql_parts = [*assignments, "updated_at = ?"]
            sql_vals = [*values, _utc_now(), task_id]
            await conn.execute(
                f"UPDATE tasks SET {', '.join(sql_parts)} WHERE task_id = ?;", sql_vals
            )
            return await self._require_task(conn, task_id)

    async def delete_task(self, task_id: str) -> None:
        async with self._immediate_tx() as conn:
            existing = await self._require_task(conn, task_id)
            if existing.status in ACTIVE_STATUSES:
                raise HarnessError(
                    ErrorCode.CONFLICT, f"Cannot delete active task {task_id}", HTTP_CONFLICT
                )
            async with conn.execute(DEPENDENT_CHECK_SQL, (task_id,)) as cursor:
                dep_row = await cursor.fetchone()
            if dep_row is not None:
                raise HarnessError(
                    ErrorCode.CONFLICT,
                    f"Task {task_id} is required by unfinished task {dep_row['task_id']}",
                    HTTP_CONFLICT,
                )
            await conn.execute("DELETE FROM tasks WHERE task_id = ?;", (task_id,))
