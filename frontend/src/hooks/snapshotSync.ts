import type { AgentSlotState, ApprovalRequest, TaskSpec, WsEvent } from "../types/protocol";
import { upsertAgent, upsertApproval, upsertTask } from "./useWorkbenchLayout";

export interface HarnessSnapshot {
  readonly tasks: readonly TaskSpec[];
  readonly agents: readonly AgentSlotState[];
  readonly approvals: readonly ApprovalRequest[];
}

export function replayEventsOnSnapshot(
  snapshot: HarnessSnapshot,
  events: readonly WsEvent[],
): HarnessSnapshot {
  let tasks = snapshot.tasks;
  let agents = snapshot.agents;
  let approvals = snapshot.approvals;
  for (const event of events) {
    switch (event.type) {
      case "agent_status":
        agents = upsertAgent(agents, event.payload);
        break;
      case "task_updated":
        tasks = upsertTask(tasks, event.payload);
        break;
      case "task_deleted":
        tasks = tasks.filter((item) => item.task_id !== event.payload.task_id);
        break;
      case "approval_required":
        approvals = upsertApproval(approvals, event.payload);
        break;
      case "approval_resolved":
        approvals = approvals.filter((item) => item.request_id !== event.payload.request_id);
        break;
      case "workspace_changed":
        break;
    }
  }
  return { tasks, agents, approvals };
}

export function replayAgentEvents(
  agents: readonly AgentSlotState[],
  events: readonly AgentSlotState[],
): readonly AgentSlotState[] {
  let next = agents;
  for (const payload of events) {
    next = upsertAgent(next, payload);
  }
  return next;
}
