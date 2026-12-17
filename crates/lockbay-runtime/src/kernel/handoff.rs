use super::{
    finalize::terminate_exhausted_goal,
    redaction::redact_text,
    root_guard::{RootConfig, spawn_root},
    rpc_wire::KernelNotice,
    service::KernelInner,
    wire::{GoalView, ProcessView},
};
use crate::{
    artifacts::{ArtifactError as E, Result},
    tasks::map_board_err,
};
use lockbay_core::{GoalId, ProcessId, ProcessState, TranscriptKind};
use lockbay_store::{Blackboard, NewGoalHandoff, NewTranscriptEvent, ProcessStatePatch};
use serde_json::json;
use std::{
    path::{Path, PathBuf},
    sync::{Arc, atomic::Ordering},
};

pub(super) const MAX_AUTO_HANDOFFS: u32 = 5;
pub(super) const PERMISSION_HANDOFF_REASON: &str = "permission_changed";

pub(super) fn state_only(next_state: ProcessState) -> ProcessStatePatch {
    ProcessStatePatch {
        next_state,
        worktree_path: None,
        snapshot_commit: None,
        exit_summary: None,
    }
}

pub(super) fn record_status_event(
    inner: &KernelInner,
    db: &std::path::Path,
    goal_id: &GoalId,
    proc_id: &ProcessId,
    payload: serde_json::Value,
) {
    let _ = inner.append_and_publish_transcript(
        db,
        &NewTranscriptEvent {
            goal_id: goal_id.clone(),
            process_id: proc_id.clone(),
            kind: TranscriptKind::Status,
            payload_json: payload.to_string(),
        },
    );
}

pub(super) fn reap_in_db(
    inner: &Arc<KernelInner>,
    board: &mut Blackboard,
    ws_id: &str,
    proc_id: &ProcessId,
    terminal: (ProcessState, String),
) -> Result<()> {
    let (next_state, summary) = terminal;
    if let Some(proc_rec) = board.get_process(proc_id).map_err(map_board_err)?
        && proc_rec.state.is_live()
    {
        let _ = board.update_process_state(
            proc_id,
            &ProcessStatePatch {
                next_state,
                worktree_path: None,
                snapshot_commit: None,
                exit_summary: Some(redact_text(&summary)),
            },
        );
        if let Ok(reaped) = board.update_process_state(proc_id, &state_only(ProcessState::Reaped)) {
            inner.emit(KernelNotice::ProcessReaped {
                workspace_id: ws_id.to_owned(),
                payload: ProcessView::from(reaped),
            });
        }
    }
    Ok(())
}

/// 原子执行 Root 接力交接：同时严格按 Goal 串行化，避免与权限变更或派生并发竞争。
pub(super) fn perform_handoff(
    inner: &Arc<KernelInner>,
    goal_id: &GoalId,
    expected_proc: &ProcessId,
    reason: &str,
) -> Result<Option<ProcessView>> {
    let lock = inner.coord.goal_lock(goal_id);
    let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
    perform_handoff_locked(inner, goal_id, expected_proc, reason)
}

pub(super) fn preserve_worktree_path(cfg: &RootConfig, proc_id: &ProcessId) -> Option<PathBuf> {
    if cfg.isolation_mode != lockbay_core::IsolationMode::Worktree {
        return None;
    }
    let from_db = Blackboard::new(&cfg.db_path)
        .ok()
        .and_then(|b| b.get_process(proc_id).ok().flatten())
        .and_then(|p| p.worktree_path)
        .map(PathBuf::from);
    from_db.filter(|p| p.is_dir())
}

pub(super) fn perform_handoff_locked(
    inner: &Arc<KernelInner>,
    goal_id: &GoalId,
    expected_proc: &ProcessId,
    reason: &str,
) -> Result<Option<ProcessView>> {
    let old_arc = {
        let mut guard = inner.roots.lock().unwrap_or_else(|e| e.into_inner());
        let Some(existing) = guard.get(goal_id) else {
            return Ok(None);
        };
        let matches = existing
            .lock()
            .is_ok_and(|r| r.process_id == *expected_proc && !r.cancel.load(Ordering::Acquire));
        if !matches {
            return Ok(None);
        }
        guard.remove(goal_id)
    };
    let Some(old_arc) = old_arc else {
        return Ok(None);
    };
    let (cfg, old_gen, turns, elapsed_ms) = {
        let mut live = old_arc.lock().unwrap_or_else(|e| e.into_inner());
        let ms = live.clock.elapsed_ms();
        live.kill_tree();
        (live.config.clone(), live.generation, live.turns, ms)
    };
    inner.budgets.add_retired_ms(goal_id, elapsed_ms);
    inner.tokens.revoke_process(expected_proc);
    let preserved_wt = preserve_worktree_path(&cfg, expected_proc);

    let mut board = Blackboard::new(&cfg.db_path).map_err(map_board_err)?;
    let auto_count = board
        .list_goal_handoffs(goal_id)
        .map_err(map_board_err)?
        .into_iter()
        .filter(|h| h.reason != PERMISSION_HANDOFF_REASON)
        .count() as u32;
    let exhausted = reason != PERMISSION_HANDOFF_REASON && auto_count >= MAX_AUTO_HANDOFFS - 1;
    let finished_state = if reason == "unexpected_exit" || exhausted {
        ProcessState::Failed
    } else {
        ProcessState::Completed
    };
    let summary = if exhausted {
        format!("Exceeded maximum automatic handoff generations ({reason})")
    } else {
        format!("Handed off generation {old_gen} ({reason})")
    };
    reap_in_db(
        inner,
        &mut board,
        &cfg.workspace_id,
        expected_proc,
        (finished_state, summary),
    )?;
    let Some(goal) = board.get_goal(goal_id).map_err(map_board_err)? else {
        return Ok(None);
    };
    if goal.state.is_terminal() {
        inner.prune_transcript_if_idle(goal_id);
        return Ok(None);
    }
    if exhausted {
        drop(board);
        terminate_exhausted_goal(inner, &cfg, goal_id);
        return Ok(None);
    }

    let snapshot_raw = json!({
        "goal_prompt": cfg.prompt,
        "previous_process_id": expected_proc.as_str(),
        "from_generation": old_gen,
        "to_generation": old_gen + 1,
        "reason": reason,
        "turns_completed": turns,
    })
    .to_string();
    let snapshot = super::redaction::project_payload_json(TranscriptKind::Handoff, &snapshot_raw);
    let handoff = board
        .record_goal_handoff(&NewGoalHandoff {
            handoff_id: format!("ho-{}", &uuid::Uuid::new_v4().simple().to_string()[..12]),
            goal_id: goal_id.clone(),
            reason: reason.into(),
            snapshot_json: snapshot.clone(),
        })
        .map_err(map_board_err)?;
    let updated_goal = board
        .get_goal(goal_id)
        .map_err(map_board_err)?
        .ok_or_else(|| E::Missing("Goal disappeared during handoff".into()))?;
    drop(board);

    let handoff_prompt = format!("[HANDOFF gen={}] {snapshot}", handoff.to_generation);
    let (_new_arc, new_proc) = spawn_root(
        inner,
        cfg.clone(),
        handoff.to_generation,
        &handoff_prompt,
        preserved_wt.as_deref().map(Path::new),
    )?;
    if let Ok(new_pid) = new_proc.process_id.parse::<ProcessId>() {
        let _ = inner.append_and_publish_transcript(
            &cfg.db_path,
            &NewTranscriptEvent {
                goal_id: goal_id.clone(),
                process_id: new_pid,
                kind: TranscriptKind::Handoff,
                payload_json: snapshot,
            },
        );
    }
    inner.emit(KernelNotice::GoalUpdated {
        workspace_id: cfg.workspace_id,
        payload: GoalView::from_record(updated_goal, Some(new_proc.process_id.clone())),
    });
    Ok(Some(new_proc))
}
