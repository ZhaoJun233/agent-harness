use crate::{StoreError, usage::Limits};
use lockbay_core::{GoalId, GoalState, IsolationMode, PermissionMode};
use rusqlite::Row;
use serde::{Deserialize, Serialize};
use std::{io, str::FromStr};

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct GoalRecord {
    pub goal_id: GoalId,
    pub workspace_id: String,
    pub title: String,
    pub prompt: String,
    pub state: GoalState,
    pub permission_mode: PermissionMode,
    pub isolation_mode: IsolationMode,
    pub generation: u32,
    pub model_name: Option<String>,
    pub reasoning_effort: Option<String>,
    pub reference_dirs: Vec<String>,
    pub usage_limits: Limits,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NewGoal {
    pub goal_id: GoalId,
    pub workspace_id: String,
    pub title: String,
    pub prompt: String,
    pub permission_mode: PermissionMode,
    pub isolation_mode: IsolationMode,
    pub model_name: Option<String>,
    pub reasoning_effort: Option<String>,
    pub reference_dirs: Vec<String>,
    pub usage_limits: Limits,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct GoalHandoffRecord {
    pub handoff_id: String,
    pub goal_id: GoalId,
    pub from_generation: u32,
    pub to_generation: u32,
    pub reason: String,
    pub snapshot_json: String,
    pub created_at: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NewGoalHandoff {
    pub handoff_id: String,
    pub goal_id: GoalId,
    pub reason: String,
    pub snapshot_json: String,
}

pub(crate) fn parse_col<T>(raw: &str, label: &str) -> Result<T, StoreError>
where
    T: FromStr,
    T::Err: std::fmt::Display,
{
    raw.parse::<T>()
        .map_err(|err| io::Error::other(format!("invalid {label}: {err}")).into())
}

pub(crate) fn map_goal_row(row: &Row<'_>) -> rusqlite::Result<Result<GoalRecord, StoreError>> {
    let goal_id_raw: String = row.get(0)?;
    let state_raw: String = row.get(4)?;
    let perm_raw: String = row.get(5)?;
    let iso_raw: String = row.get(6)?;
    let generation_raw: i64 = row.get(7)?;
    let ref_dirs_raw: String = row.get(10)?;
    let limits_raw: Option<String> = row.get(11)?;
    let record = (|| -> Result<GoalRecord, StoreError> {
        let generation = u32::try_from(generation_raw)
            .map_err(|_| io::Error::other("invalid goal generation"))?;
        let reference_dirs: Vec<String> = serde_json::from_str(&ref_dirs_raw)?;
        let usage_limits: Limits = match limits_raw.filter(|s| !s.is_empty()) {
            Some(raw) => serde_json::from_str(&raw)?,
            None => Limits::default(),
        };
        Ok(GoalRecord {
            goal_id: parse_col(&goal_id_raw, "goal_id")?,
            workspace_id: row.get(1)?,
            title: row.get(2)?,
            prompt: row.get(3)?,
            state: parse_col(&state_raw, "goal_state")?,
            permission_mode: parse_col(&perm_raw, "permission_mode")?,
            isolation_mode: parse_col(&iso_raw, "isolation_mode")?,
            generation,
            model_name: row.get(8)?,
            reasoning_effort: row.get(9)?,
            reference_dirs,
            usage_limits,
            created_at: row.get(12)?,
            updated_at: row.get(13)?,
        })
    })();
    Ok(record)
}

pub(crate) fn map_handoff_row(
    row: &Row<'_>,
) -> rusqlite::Result<Result<GoalHandoffRecord, StoreError>> {
    let goal_id_raw: String = row.get(1)?;
    let from_raw: i64 = row.get(2)?;
    let to_raw: i64 = row.get(3)?;
    let record = (|| -> Result<GoalHandoffRecord, StoreError> {
        Ok(GoalHandoffRecord {
            handoff_id: row.get(0)?,
            goal_id: parse_col(&goal_id_raw, "goal_id")?,
            from_generation: u32::try_from(from_raw)
                .map_err(|_| io::Error::other("invalid from_generation"))?,
            to_generation: u32::try_from(to_raw)
                .map_err(|_| io::Error::other("invalid to_generation"))?,
            reason: row.get(4)?,
            snapshot_json: row.get(5)?,
            created_at: row.get(6)?,
        })
    })();
    Ok(record)
}
