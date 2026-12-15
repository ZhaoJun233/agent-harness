use crate::{auth, terminal};
use lockbay_runtime::{kernel, mcp_hub, skills};
use schemars::JsonSchema;
use serde_json::{Map, Value};
use std::{error::Error, io};

fn put_ser<T: JsonSchema>(
    map: &mut Map<String, Value>,
    generator: &schemars::SchemaGenerator,
    key: &str,
) -> Result<(), Box<dyn Error>> {
    let schema = generator.clone().into_root_schema_for::<T>();
    map.insert(key.into(), serde_json::to_value(schema)?);
    Ok(())
}

fn put_de<T: JsonSchema>(map: &mut Map<String, Value>, key: &str) -> Result<(), Box<dyn Error>> {
    let schema = schemars::schema_for!(T);
    map.insert(key.into(), serde_json::to_value(schema)?);
    Ok(())
}

pub(super) fn print() -> Result<(), Box<dyn Error>> {
    let generator = schemars::generate::SchemaSettings::draft2020_12()
        .for_serialize()
        .into_generator();
    let mut map = Map::new();
    put_ser::<lockbay_runtime::personal::Discovery>(&mut map, &generator, "discovery")?;
    put_ser::<lockbay_runtime::personal::Servers>(&mut map, &generator, "servers")?;
    put_ser::<lockbay_runtime::personal::Jobs>(&mut map, &generator, "jobs")?;
    put_ser::<lockbay_runtime::personal::Page>(&mut map, &generator, "records")?;
    put_ser::<lockbay_runtime::personal::Record>(&mut map, &generator, "memory_record")?;
    put_ser::<lockbay_runtime::personal::Deleted>(&mut map, &generator, "deleted_record")?;
    put_de::<lockbay_runtime::personal::NewRecord>(&mut map, "new_record")?;
    put_ser::<lockbay_runtime::Health>(&mut map, &generator, "health")?;
    put_ser::<auth::WsTicket>(&mut map, &generator, "ws_ticket")?;
    put_ser::<lockbay_runtime::Snapshot>(&mut map, &generator, "snapshot")?;
    put_ser::<lockbay_runtime::Agents>(&mut map, &generator, "agents")?;
    put_ser::<lockbay_runtime::Closed>(&mut map, &generator, "close")?;
    put_ser::<lockbay_runtime::files::Listing>(&mut map, &generator, "listing")?;
    put_ser::<lockbay_runtime::files::Preview>(&mut map, &generator, "preview")?;
    put_ser::<lockbay_runtime::files::Written>(&mut map, &generator, "written")?;
    put_ser::<lockbay_runtime::worktrees::Diff>(&mut map, &generator, "diff")?;
    put_ser::<lockbay_runtime::worktrees::Merged>(&mut map, &generator, "merged")?;
    put_ser::<lockbay_runtime::worktrees::Removed>(&mut map, &generator, "removed")?;
    put_ser::<lockbay_runtime::tasks::TaskSpec>(&mut map, &generator, "task")?;
    put_ser::<lockbay_runtime::tasks::DeletedTask>(&mut map, &generator, "deleted_task")?;
    put_ser::<lockbay_runtime::tasks::TaskLog>(&mut map, &generator, "task_log")?;
    put_ser::<lockbay_runtime::discovery::Browse>(&mut map, &generator, "browse")?;
    put_ser::<lockbay_runtime::discovery::Preset>(&mut map, &generator, "preset")?;
    put_ser::<lockbay_runtime::discovery::BrowserStatus>(&mut map, &generator, "cdp_status")?;
    put_ser::<lockbay_runtime::discovery::PortList>(&mut map, &generator, "ports")?;
    put_ser::<lockbay_runtime::preview::SessionInfo>(&mut map, &generator, "preview_session")?;
    put_ser::<lockbay_runtime::preview::ClosedSession>(&mut map, &generator, "closed_session")?;
    put_ser::<lockbay_runtime::preview::DesignNote>(&mut map, &generator, "design_note")?;
    put_de::<lockbay_runtime::preview::CreateSession>(&mut map, "new_session")?;
    put_de::<lockbay_runtime::preview::NoteRequest>(&mut map, "new_note")?;
    put_ser::<lockbay_runtime::manual::Killed>(&mut map, &generator, "killed")?;
    put_ser::<lockbay_runtime::manual::Approval>(&mut map, &generator, "approval")?;
    put_ser::<lockbay_runtime::manual::ScheduleState>(&mut map, &generator, "schedule_state")?;
    put_de::<lockbay_runtime::manual::ScheduleConfig>(&mut map, "schedule_config")?;
    put_ser::<lockbay_runtime::manual::CheckResult>(&mut map, &generator, "policy_check")?;
    put_de::<lockbay_runtime::manual::Start>(&mut map, "start")?;
    put_de::<lockbay_runtime::manual::Decision>(&mut map, "decision")?;
    put_de::<terminal::Frame>(&mut map, "terminal_frame")?;
    put_ser::<kernel::AgentOsPresetView>(&mut map, &generator, "agent_os_preset")?;
    put_ser::<kernel::GoalView>(&mut map, &generator, "goal")?;
    put_de::<kernel::CreateGoalRequest>(&mut map, "create_goal")?;
    put_de::<kernel::GoalMessageRequest>(&mut map, "goal_message")?;
    put_de::<kernel::UpdatePermissionRequest>(&mut map, "update_permission")?;
    put_ser::<kernel::ProcessView>(&mut map, &generator, "process")?;
    put_ser::<kernel::TranscriptEventView>(&mut map, &generator, "transcript_event")?;
    put_ser::<kernel::ProcessLogView>(&mut map, &generator, "process_log")?;
    put_ser::<kernel::ProcessReviewView>(&mut map, &generator, "process_review")?;
    put_ser::<kernel::ProcessUsageView>(&mut map, &generator, "process_usage")?;
    put_ser::<skills::SkillIndex>(&mut map, &generator, "skill_index")?;
    put_ser::<skills::SkillDocument>(&mut map, &generator, "skill_document")?;
    put_ser::<mcp_hub::McpToolInfo>(&mut map, &generator, "mcp_tool")?;
    put_de::<kernel::McpListRequest>(&mut map, "mcp_list")?;
    put_de::<kernel::McpCallBody>(&mut map, "mcp_call")?;
    put_de::<kernel::ReapRequest>(&mut map, "reap")?;
    put_de::<kernel::ForkWorkerRequest>(&mut map, "fork_worker")?;
    put_de::<kernel::SpawnProbeRequest>(&mut map, "spawn_probe")?;
    put_de::<kernel::AwaitProcessesRequest>(&mut map, "await_processes_request")?;
    put_ser::<kernel::AwaitProcessesResponse>(&mut map, &generator, "await_processes_response")?;
    put_de::<kernel::AskParentRequest>(&mut map, "ask_parent")?;
    put_de::<kernel::ReplyAskRequest>(&mut map, "reply_ask")?;
    put_de::<kernel::DesktopReplyAskRequest>(&mut map, "desktop_reply_ask")?;
    put_ser::<kernel::ProcessAskView>(&mut map, &generator, "process_ask")?;
    put_de::<kernel::ProcessMessageRequest>(&mut map, "process_message")?;
    put_de::<kernel::SpawnReviewRequest>(&mut map, "spawn_review")?;
    put_de::<kernel::SubmitVerdictRequest>(&mut map, "submit_verdict")?;
    put_ser::<kernel::VerdictView>(&mut map, &generator, "verdict")?;
    put_de::<kernel::MergeWorkerRequest>(&mut map, "merge_worker_request")?;
    put_ser::<kernel::MergeWorkerResponse>(&mut map, &generator, "merge_worker_response")?;
    put_ser::<kernel::GcReport>(&mut map, &generator, "gc_report")?;
    put_ser::<kernel::KernelNotice>(&mut map, &generator, "kernel_notice")?;
    serde_json::to_writer_pretty(io::stdout().lock(), &Value::Object(map))?;
    Ok(())
}
