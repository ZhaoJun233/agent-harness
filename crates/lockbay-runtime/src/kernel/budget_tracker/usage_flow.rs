use super::{
    usage_decimal::{accumulate_minor, parse_usd_nano},
    usage_parse::{CostInput, EventCost},
    usage_state::ProcessUsageState,
};
use lockbay_core::{GoalId, ProcessId};
use lockbay_store::{Blackboard, usage::Charge};

pub(super) struct ClaudeMessageInput {
    pub(super) key: String,
    pub(super) tokens: i64,
    pub(super) cost: Option<EventCost>,
}

pub(super) struct ClaudeResultInput {
    pub(super) key: String,
    pub(super) tokens: Option<i64>,
    pub(super) cost: Option<EventCost>,
}

pub(super) struct Settlement {
    pub(super) key: String,
    pub(super) tokens: Option<i64>,
    pub(super) cost: Option<EventCost>,
}

pub(super) fn handle_claude_message(
    board: &mut Blackboard,
    state: &mut ProcessUsageState,
    goal_id: &GoalId,
    proc_id: &ProcessId,
    input: ClaudeMessageInput,
) -> bool {
    if !state.seen.insert(input.key.clone()) {
        return false;
    }
    if let Some(cost) = input.cost {
        let settled = settle_event(
            board,
            state,
            goal_id,
            proc_id,
            Settlement {
                key: input.key,
                tokens: Some(input.tokens),
                cost: Some(cost),
            },
        );
        if settled {
            state.claude_tokens_settled = true;
        }
        return settled;
    }
    // Always defer Claude message tokens until the terminal result so token usage and
    // total_cost_usd settle as a single request, regardless of whether a cost limit is set.
    state.pending_tokens = state.pending_tokens.saturating_add(input.tokens);
    true
}

pub(super) fn handle_claude_result(
    board: &mut Blackboard,
    state: &mut ProcessUsageState,
    goal_id: &GoalId,
    proc_id: &ProcessId,
    input: ClaudeResultInput,
) -> bool {
    if !state.seen.insert(input.key.clone()) {
        return false;
    }
    let pending = std::mem::take(&mut state.pending_tokens);
    let tokens = if pending > 0 {
        Some(pending)
    } else if state.claude_tokens_settled {
        Some(0)
    } else {
        input.tokens
    };
    state.claude_tokens_settled = false;
    if tokens == Some(0) && input.cost.is_none() {
        return false;
    }
    if tokens.is_none() && input.cost.is_none() {
        return false;
    }
    settle_event(
        board,
        state,
        goal_id,
        proc_id,
        Settlement {
            key: input.key,
            tokens,
            cost: input.cost,
        },
    )
}

pub(super) fn settle_event(
    board: &mut Blackboard,
    state: &mut ProcessUsageState,
    goal_id: &GoalId,
    proc_id: &ProcessId,
    request: Settlement,
) -> bool {
    let Settlement { key, tokens, cost } = request;
    let mut residual_update: Option<(String, i128)> = None;
    let charge = match cost {
        None => None,
        Some(cost) => {
            let usage = board.goal_usage(goal_id).ok();
            let mismatch = usage
                .as_ref()
                .and_then(|usage| usage.limits.cost.as_ref())
                .is_some_and(|limit| limit.currency != cost.currency);
            if mismatch {
                // Keep mismatched currency as a visible missing settlement gap.
                None
            } else {
                match resolve_charge(state, &cost) {
                    Some((charge, update)) => {
                        residual_update = Some(update);
                        Some(charge)
                    }
                    None => None,
                }
            }
        }
    };
    if board.admit_process_usage(goal_id, proc_id, &key).is_err() {
        return false;
    }
    if board
        .settle_process_usage(proc_id, &key, tokens, charge)
        .is_err()
    {
        return false;
    }
    if let Some((currency, residual)) = residual_update {
        state.residual.insert(currency, residual);
    }
    true
}

fn resolve_charge(state: &ProcessUsageState, cost: &EventCost) -> Option<(Charge, (String, i128))> {
    match &cost.input {
        CostInput::Minor(minor) => {
            if *minor < 0 {
                return None;
            }
            let residual = state.residual.get(&cost.currency).copied().unwrap_or(0);
            Some((
                Charge {
                    currency: cost.currency.clone(),
                    minor: *minor,
                },
                (cost.currency.clone(), residual),
            ))
        }
        CostInput::Decimal(raw) => {
            let units = parse_usd_nano(raw)?;
            let mut residual = state.residual.get(&cost.currency).copied().unwrap_or(0);
            let minor = accumulate_minor(&mut residual, units);
            Some((
                Charge {
                    currency: cost.currency.clone(),
                    minor,
                },
                (cost.currency.clone(), residual),
            ))
        }
    }
}
