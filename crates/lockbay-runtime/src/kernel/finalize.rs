use super::{
    gc_worktree::cleanup_goal_worktrees, root_guard::RootConfig, rpc_wire::KernelNotice,
    service::KernelInner,
};
use lockbay_core::{GoalId, GoalState};
use lockbay_store::Blackboard;
use std::sync::Arc;

/// Root 耗尽最大交接代数后，先强杀全量活跃子进程并吊销整 Goal 令牌，再拆解 Worktree 与置 Goal 终态。
pub(super) fn terminate_exhausted_goal(
    inner: &Arc<KernelInner>,
    cfg: &RootConfig,
    goal_id: &GoalId,
) {
    inner.children.cancel_goal_children(inner, goal_id);
    inner.tokens.revoke_goal(goal_id);
    let _ = cleanup_goal_worktrees(&cfg.repo_root, goal_id);
    super::session_meta::mark_failure(&cfg.db_path, goal_id, "transient_process_crash", true);
    if let Ok(mut board) = Blackboard::new(&cfg.db_path)
        && let Ok(Some(cur)) = board.get_goal(goal_id)
        && !cur.state.is_terminal()
        && let Ok(failed_goal) = board.update_goal_state(goal_id, GoalState::Failed)
    {
        let view = super::session_meta::goal_view_with_meta(&board, failed_goal, None);
        inner.emit(KernelNotice::GoalUpdated {
            workspace_id: cfg.workspace_id.clone(),
            payload: view,
        });
    }
    inner.budgets.clear_goal(goal_id);
    inner.prune_transcript_if_idle(goal_id);
}
