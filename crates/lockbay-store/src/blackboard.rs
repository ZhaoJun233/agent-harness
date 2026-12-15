use crate::{
    StoreError,
    task_record::{BoardError, NewTask, RetryPatch, TaskRecord, TaskStatus, map_row},
};
use rusqlite::{Connection, OpenFlags, OptionalExtension, TransactionBehavior, params};
use std::{collections::HashSet, fs, io, path::Path};

const SCHEMA_SQL: &str = "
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
    execution_ns INTEGER NOT NULL DEFAULT 0,
    verification_ns INTEGER NOT NULL DEFAULT 0,
    summary_result TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);";

const SELECT_COLS: &str = "task_id,title,prompt,design_assets,verify_cmd,depends_on,status,\
assigned_agent_id,worktree_id,worktree_path,base_commit,snapshot_commit,attempt_count,\
summary_result,created_at,updated_at";

const DEPENDENT_CHECK_SQL: &str = "SELECT c.task_id FROM tasks AS c WHERE c.status != 'COMPLETED' \
AND EXISTS (SELECT 1 FROM json_each(c.depends_on) AS dep WHERE dep.value = ?1) LIMIT 1;";

pub struct Blackboard {
    pub(crate) conn: Connection,
}

impl Blackboard {
    pub fn new(path: &Path) -> Result<Self, BoardError> {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).map_err(StoreError::from)?;
        }
        if let Ok(meta) = path.symlink_metadata()
            && (!meta.is_file() || meta.is_symlink())
        {
            return Err(StoreError::Io(io::Error::other("unexpected blackboard file type")).into());
        }
        let flags = OpenFlags::SQLITE_OPEN_READ_WRITE
            | OpenFlags::SQLITE_OPEN_CREATE
            | OpenFlags::SQLITE_OPEN_NOFOLLOW;
        let conn = Connection::open_with_flags(path, flags).map_err(StoreError::from)?;
        conn.execute_batch(
            "PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA synchronous=NORMAL;",
        )
        .map_err(StoreError::from)?;
        conn.execute_batch(SCHEMA_SQL).map_err(StoreError::from)?;
        ensure_columns(&conn)?;
        conn.execute_batch(crate::usage::SCHEMA)
            .map_err(StoreError::from)?;
        crate::goals::init_all(&conn)?;
        Ok(Self { conn })
    }

    pub fn list(&self) -> Result<Vec<TaskRecord>, BoardError> {
        let sql = format!("SELECT {SELECT_COLS} FROM tasks ORDER BY created_at ASC, rowid ASC;");
        let mut stmt = self.conn.prepare(&sql).map_err(StoreError::from)?;
        let rows = stmt
            .query_map([], map_row)
            .map_err(StoreError::from)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(StoreError::from)?;
        rows.into_iter()
            .map(|r| r.map_err(BoardError::from))
            .collect()
    }

    pub fn get(&self, task_id: &str) -> Result<Option<TaskRecord>, BoardError> {
        fetch_task(&self.conn, task_id)
    }

    pub fn create(&mut self, task: &NewTask) -> Result<TaskRecord, BoardError> {
        self.create_metered(task, &Default::default())
    }
}

impl Blackboard {
    pub fn create_metered(
        &mut self,
        task: &NewTask,
        limits: &crate::usage::Limits,
    ) -> Result<TaskRecord, BoardError> {
        let mut seen = HashSet::new();
        let deps: Vec<String> = task
            .depends_on
            .iter()
            .filter(|id| seen.insert((*id).clone()))
            .cloned()
            .collect();
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(StoreError::from)?;
        for dep_id in &deps {
            if fetch_task(&tx, dep_id)?.is_none() {
                return Err(BoardError::Validation(format!(
                    "Dependency task not found: {dep_id}"
                )));
            }
        }
        let now: String = tx
            .query_row(
                "SELECT strftime('%Y-%m-%dT%H:%M:%f+00:00','now');",
                [],
                |r| r.get(0),
            )
            .map_err(StoreError::from)?;
        let deps_json = serde_json::to_string(&deps).map_err(StoreError::from)?;
        let assets_json = task
            .design_assets
            .as_ref()
            .map(serde_json::to_string)
            .transpose()
            .map_err(StoreError::from)?;
        tx.execute(
            "INSERT INTO tasks (task_id,title,prompt,verify_cmd,depends_on,status,created_at,updated_at,design_assets) \
             VALUES (?1,?2,?3,?4,?5,'PENDING',?6,?7,?8);",
            params![
                task.task_id,
                task.title,
                task.prompt,
                task.verify_cmd,
                deps_json,
                now,
                now,
                assets_json
            ],
        )
        .map_err(StoreError::from)?;
        limits.insert(&tx, &task.task_id)?;
        let created = require_task(&tx, &task.task_id)?;
        tx.commit().map_err(StoreError::from)?;
        Ok(created)
    }

    pub fn retry(&mut self, task_id: &str, patch: &RetryPatch) -> Result<TaskRecord, BoardError> {
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(StoreError::from)?;
        let existing = require_task(&tx, task_id)?;
        if existing.status != TaskStatus::Failed {
            return Err(BoardError::Conflict(format!(
                "Only FAILED tasks can be retried (current: {})",
                existing.status.as_str()
            )));
        }
        tx.execute(
            "UPDATE tasks SET status='PENDING',prompt=?1,verify_cmd=?2,assigned_agent_id=NULL,\
             worktree_id=NULL,worktree_path=NULL,base_commit=NULL,snapshot_commit=NULL,\
             summary_result=NULL,updated_at=strftime('%Y-%m-%dT%H:%M:%f+00:00','now') WHERE task_id=?3;",
            params![patch.prompt, patch.verify_cmd, task_id],
        )
        .map_err(StoreError::from)?;
        let updated = require_task(&tx, task_id)?;
        tx.commit().map_err(StoreError::from)?;
        Ok(updated)
    }

    pub fn delete(&mut self, task_id: &str) -> Result<(), BoardError> {
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(StoreError::from)?;
        let existing = require_task(&tx, task_id)?;
        if existing.status.is_active() {
            return Err(BoardError::Conflict(format!(
                "Cannot delete active task {task_id}"
            )));
        }
        let dependent: Option<String> = tx
            .query_row(DEPENDENT_CHECK_SQL, [task_id], |r| r.get(0))
            .optional()
            .map_err(StoreError::from)?;
        if let Some(child_id) = dependent {
            return Err(BoardError::Conflict(format!(
                "Task {task_id} is required by unfinished task {child_id}"
            )));
        }
        crate::usage::remove(&tx, task_id)?;
        tx.execute("DELETE FROM tasks WHERE task_id=?1;", [task_id])
            .map_err(StoreError::from)?;
        tx.commit().map_err(StoreError::from)?;
        Ok(())
    }
}

fn ensure_columns(conn: &Connection) -> Result<(), BoardError> {
    let mut stmt = conn
        .prepare("PRAGMA table_info(tasks);")
        .map_err(StoreError::from)?;
    let cols: HashSet<String> = stmt
        .query_map([], |r| r.get::<_, String>(1))
        .map_err(StoreError::from)?
        .collect::<Result<_, _>>()
        .map_err(StoreError::from)?;
    if !cols.contains("snapshot_commit") {
        conn.execute("ALTER TABLE tasks ADD COLUMN snapshot_commit TEXT;", [])
            .map_err(StoreError::from)?;
    }
    if !cols.contains("design_assets") {
        conn.execute("ALTER TABLE tasks ADD COLUMN design_assets TEXT;", [])
            .map_err(StoreError::from)?;
    }
    for column in ["execution_ns", "verification_ns"] {
        if !cols.contains(column) {
            conn.execute(
                &format!("ALTER TABLE tasks ADD COLUMN {column} INTEGER NOT NULL DEFAULT 0"),
                [],
            )
            .map_err(StoreError::from)?;
        }
    }
    Ok(())
}

fn fetch_task(conn: &Connection, task_id: &str) -> Result<Option<TaskRecord>, BoardError> {
    let sql = format!("SELECT {SELECT_COLS} FROM tasks WHERE task_id = ?1;");
    match conn
        .query_row(&sql, [task_id], map_row)
        .optional()
        .map_err(StoreError::from)?
    {
        Some(parsed) => Ok(Some(parsed?)),
        None => Ok(None),
    }
}

pub(crate) fn require_task(conn: &Connection, task_id: &str) -> Result<TaskRecord, BoardError> {
    fetch_task(conn, task_id)?
        .ok_or_else(|| BoardError::NotFound(format!("Task not found: {task_id}")))
}
