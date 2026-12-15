use super::{
    gc_worktree::{cleanup_goal_worktrees, cleanup_process_worktree},
    root_guard::{RootConfig, spawn_root},
    rpc_wire::KernelNotice,
    service::KernelInner,
    wire::{GoalView, ProcessView},
};
use crate::{
    artifacts::{ArtifactError as E, Result},
    tasks::map_board_err,
};
use lockbay_core::{GoalId, GoalState, ProcessId, ProcessState, TranscriptKind};
use lockbay_store::{Blackboard, NewGoalHandoff, NewTranscriptEvent, ProcessStatePatch};
use serde_json::json;
use std::sync::{Arc, atomic::Ordering};

pub(super) const MAX_AUTO_HANDOFFS: u32 = 5;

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
                exit_summary: Some(summary),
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

/// Root 耗尽最大交接代数后，先强杀全量活跃子进程并吊销整 Goal 令牌，再拆解 Worktree 与置 Goal 终态。
fn terminate_exhausted_goal(inner: &Arc<KernelInner>, cfg: &RootConfig, goal_id: &GoalId) {
    inner.children.cancel_goal_children(inner, goal_id);
    inner.tokens.revoke_goal(goal_id);
    let _ = cleanup_goal_worktrees(&cfg.repo_root, goal_id);
    if let Ok(mut board) = Blackboard::new(&cfg.db_path)
        && let Ok(Some(cur)) = board.get_goal(goal_id)
        && !cur.state.is_terminal()
        && let Ok(failed_goal) = board.update_goal_state(goal_id, GoalState::Failed)
    {
        inner.emit(KernelNotice::GoalUpdated {
            workspace_id: cfg.workspace_id.clone(),
            payload: GoalView::from_record(failed_goal, None),
        });
    }
    inner.budgets.clear_goal(goal_id);
    inner.prune_transcript_if_idle(goal_id);
}

/// 原子执行 Root 接力交接（`generation -> generation + 1`）：回收旧进程与令牌、写交接快照、拉起新 Root 并保持同一 `goal_id` 对话流连续。
pub(super) fn perform_handoff(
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
    let _ = cleanup_process_worktree(&cfg.repo_root, expected_proc);

    let mut board = Blackboard::new(&cfg.db_path).map_err(map_board_err)?;
    let exhausted = old_gen >= MAX_AUTO_HANDOFFS;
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
    // 无论 Goal 是否已终态或达到最大交接代数，均先将已击杀进程收敛至 Reaped。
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

    let snapshot = json!({
        "goal_prompt": cfg.prompt,
        "previous_process_id": expected_proc.as_str(),
        "from_generation": old_gen,
        "to_generation": old_gen + 1,
        "reason": reason,
        "turns_completed": turns,
    })
    .to_string();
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
    let (_new_arc, new_proc) =
        spawn_root(inner, cfg.clone(), handoff.to_generation, &handoff_prompt)?;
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

pub(super) fn finalize_failed_root(
    inner: &Arc<KernelInner>,
    cfg: &RootConfig,
    proc_id: &ProcessId,
) -> Result<()> {
    let removed = {
        let mut guard = inner.roots.lock().unwrap_or_else(|e| e.into_inner());
        let matches = guard
            .get(&cfg.goal_id)
            .is_some_and(|arc| arc.lock().is_ok_and(|r| r.process_id == *proc_id));
        if matches {
            guard.remove(&cfg.goal_id)
        } else {
            None
        }
    };
    if let Some(arc) = removed {
        let elapsed_ms = {
            let mut r = arc.lock().unwrap_or_else(|e| e.into_inner());
            let ms = r.clock.elapsed_ms();
            r.kill_tree();
            ms
        };
        inner.budgets.add_retired_ms(&cfg.goal_id, elapsed_ms);
    }
    inner.tokens.revoke_process(proc_id);
    let mut board = Blackboard::new(&cfg.db_path).map_err(map_board_err)?;
    reap_in_db(
        inner,
        &mut board,
        &cfg.workspace_id,
        proc_id,
        (
            ProcessState::Failed,
            "Exceeded maximum automatic handoff generations".into(),
        ),
    )?;
    drop(board);
    terminate_exhausted_goal(inner, cfg, &cfg.goal_id);
    Ok(())
}
