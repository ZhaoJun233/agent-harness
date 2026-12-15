pub(crate) const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS goals (
    goal_id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    title TEXT NOT NULL,
    prompt TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN (
        'ACTIVE','WAITING_APPROVAL','WAITING_INPUT','REVIEWING',
        'COMPLETED','FAILED','CANCELLED'
    )),
    permission_mode TEXT NOT NULL CHECK(permission_mode IN (
        'ask','accept_edits','auto','full_access'
    )),
    isolation_mode TEXT NOT NULL CHECK(isolation_mode IN (
        'shared_read_only','shared_read_write','worktree'
    )),
    generation INTEGER NOT NULL CHECK(generation >= 1),
    model_name TEXT,
    reasoning_effort TEXT,
    reference_dirs_json TEXT NOT NULL DEFAULT '[]',
    usage_limits_json TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS idx_goals_ws_state ON goals(workspace_id, state, created_at);

CREATE TABLE IF NOT EXISTS goal_handoffs (
    handoff_id TEXT PRIMARY KEY,
    goal_id TEXT NOT NULL REFERENCES goals(goal_id) ON DELETE CASCADE,
    from_generation INTEGER NOT NULL CHECK(from_generation >= 1),
    to_generation INTEGER NOT NULL CHECK(to_generation = from_generation + 1),
    reason TEXT NOT NULL,
    snapshot_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE(goal_id, from_generation, to_generation)
) STRICT;
CREATE INDEX IF NOT EXISTS idx_goal_handoffs_goal ON goal_handoffs(goal_id, to_generation);";
