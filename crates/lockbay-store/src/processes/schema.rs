pub(crate) const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS processes (
    process_id TEXT PRIMARY KEY,
    goal_id TEXT NOT NULL REFERENCES goals(goal_id) ON DELETE CASCADE,
    parent_id TEXT REFERENCES processes(process_id) ON DELETE RESTRICT,
    kind TEXT NOT NULL CHECK(kind IN ('root','worker','probe','reviewer')),
    state TEXT NOT NULL CHECK(state IN (
        'STARTING','RUNNING','PAUSED','WAITING_APPROVAL','WAITING_INPUT',
        'COMPLETED','FAILED','CANCELLED','REAPED'
    )),
    isolation_mode TEXT NOT NULL CHECK(isolation_mode IN (
        'shared_read_only','shared_read_write','worktree'
    )),
    context_mode TEXT NOT NULL CHECK(context_mode IN (
        'persistent','inherit','fresh'
    )),
    cap_mask INTEGER NOT NULL CHECK(cap_mask >= 0),
    depth INTEGER NOT NULL CHECK(depth >= 0),
    generation INTEGER NOT NULL CHECK(generation >= 1),
    preset_id TEXT NOT NULL,
    model_name TEXT,
    reasoning_effort TEXT,
    worktree_path TEXT,
    snapshot_commit TEXT,
    exit_summary TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    CHECK(kind != 'probe' OR worktree_path IS NULL),
    CHECK(kind != 'reviewer' OR context_mode = 'fresh')
) STRICT;
CREATE INDEX IF NOT EXISTS idx_processes_goal ON processes(goal_id, depth, created_at);
CREATE INDEX IF NOT EXISTS idx_processes_parent ON processes(parent_id);

CREATE TABLE IF NOT EXISTS process_verdicts (
    verdict_id TEXT PRIMARY KEY,
    goal_id TEXT NOT NULL REFERENCES goals(goal_id) ON DELETE CASCADE,
    reviewer_process_id TEXT NOT NULL REFERENCES processes(process_id) ON DELETE CASCADE,
    target_process_id TEXT REFERENCES processes(process_id) ON DELETE SET NULL,
    status TEXT NOT NULL CHECK(status IN ('PASS','NEEDS_FIX')),
    summary TEXT NOT NULL,
    findings_json TEXT NOT NULL,
    snapshot_commit TEXT,
    created_at TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS idx_verdicts_goal ON process_verdicts(goal_id, created_at);
CREATE INDEX IF NOT EXISTS idx_verdicts_reviewer ON process_verdicts(reviewer_process_id);

CREATE TABLE IF NOT EXISTS process_asks (
    ask_id TEXT PRIMARY KEY,
    goal_id TEXT NOT NULL REFERENCES goals(goal_id) ON DELETE CASCADE,
    from_process_id TEXT NOT NULL REFERENCES processes(process_id) ON DELETE CASCADE,
    to_process_id TEXT REFERENCES processes(process_id) ON DELETE SET NULL,
    question TEXT NOT NULL,
    answer TEXT,
    escalated_to_user INTEGER NOT NULL DEFAULT 0 CHECK(escalated_to_user IN (0, 1)),
    status TEXT NOT NULL CHECK(status IN ('OPEN','ANSWERED','CANCELLED')),
    created_at TEXT NOT NULL,
    answered_at TEXT,
    CHECK((status = 'ANSWERED') = (answer IS NOT NULL AND answered_at IS NOT NULL))
) STRICT;
CREATE INDEX IF NOT EXISTS idx_asks_goal_status ON process_asks(goal_id, status, created_at);
CREATE INDEX IF NOT EXISTS idx_asks_from ON process_asks(from_process_id, status);";
