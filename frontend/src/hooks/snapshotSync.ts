import type { AgentSlotState, ApprovalRequest, TaskSpec, WsEvent } from "../types/protocol";
import { upsertAgent, upsertApproval, upsertTask } from "./useWorkbenchLayout";

export interface HarnessSnapshot {
  readonly tasks: readonly TaskSpec[];
  readonly agents: readonly AgentSlotState[];
  readonly approvals: readonly ApprovalRequest[];
}

export interface AgentSyncTicket {
  readonly epoch: number;
  readonly seq: number;
}

export interface AgentsSnapshotPayload {
  readonly agents: readonly AgentSlotState[];
  readonly orchestrator_running: boolean;
  readonly auto_fix_enabled: boolean;
}

export interface WsEventDispatchers {
  readonly onAgentStatus: (slot: AgentSlotState) => void;
  readonly onTaskUpdated: (task: TaskSpec) => void;
  readonly onTaskDeleted: (taskId: string) => void;
  readonly onApprovalRequired: (req: ApprovalRequest) => void;
  readonly onApprovalResolved: (requestId: string) => void;
  readonly onWorkspaceChanged: (event: WsEvent & { type: "workspace_changed" }) => void;
}

export function dispatchWsEvent(event: WsEvent, d: WsEventDispatchers): void {
  switch (event.type) {
    case "agent_status":
      d.onAgentStatus(event.payload);
      break;
    case "task_updated":
      d.onTaskUpdated(event.payload);
      break;
    case "task_deleted":
      d.onTaskDeleted(event.payload.task_id);
      break;
    case "approval_required":
      d.onApprovalRequired(event.payload);
      break;
    case "approval_resolved":
      d.onApprovalResolved(event.payload.request_id);
      break;
    case "workspace_changed":
      d.onWorkspaceChanged(event);
      break;
  }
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

export function createSnapshotCoordinator() {
  let refreshEpoch = 0;
  let refreshBuffer: WsEvent[] | null = null;
  let nextAgentSeq = 0;
  let appliedAgentSeq = 0;
  const agentBuffers = new Map<number, AgentSlotState[]>();

  return {
    isCurrentRefresh: (epoch: number): boolean => epoch === refreshEpoch,
    beginRefresh(): number {
      refreshEpoch += 1;
      refreshBuffer = [];
      appliedAgentSeq = nextAgentSeq;
      agentBuffers.clear();
      return refreshEpoch;
    },
    finishRefresh(epoch: number, snapshot: HarnessSnapshot | null): HarnessSnapshot | null {
      if (epoch !== refreshEpoch) return null;
      const buffered = refreshBuffer ?? [];
      refreshBuffer = null;
      return snapshot ? replayEventsOnSnapshot(snapshot, buffered) : null;
    },
    beginAgentSync(): AgentSyncTicket {
      const seq = ++nextAgentSeq;
      agentBuffers.set(seq, []);
      return { epoch: refreshEpoch, seq };
    },
    finishAgentSync(
      ticket: AgentSyncTicket,
      agents: readonly AgentSlotState[] | null,
    ): readonly AgentSlotState[] | null {
      if (ticket.epoch !== refreshEpoch) return null;
      const buffered = agentBuffers.get(ticket.seq);
      agentBuffers.delete(ticket.seq);
      if (!agents || ticket.seq <= appliedAgentSeq) {
        return null;
      }
      appliedAgentSeq = ticket.seq;
      for (const pendingSeq of Array.from(agentBuffers.keys())) {
        if (pendingSeq <= ticket.seq) agentBuffers.delete(pendingSeq);
      }
      return replayAgentEvents(agents, buffered ?? []);
    },
    finishAgentsSnapshot(
      ticket: AgentSyncTicket,
      snapshot: AgentsSnapshotPayload | null,
    ): AgentsSnapshotPayload | null {
      if (ticket.epoch !== refreshEpoch) return null;
      const buffered = agentBuffers.get(ticket.seq);
      agentBuffers.delete(ticket.seq);
      if (!snapshot || ticket.seq <= appliedAgentSeq) {
        return null;
      }
      appliedAgentSeq = ticket.seq;
      for (const pendingSeq of Array.from(agentBuffers.keys())) {
        if (pendingSeq <= ticket.seq) agentBuffers.delete(pendingSeq);
      }
      return {
        agents: replayAgentEvents(snapshot.agents, buffered ?? []),
        orchestrator_running: snapshot.orchestrator_running,
        auto_fix_enabled: snapshot.auto_fix_enabled,
      };
    },
    advanceAgentSeq(): void {
      nextAgentSeq += 1;
      appliedAgentSeq = nextAgentSeq;
      agentBuffers.clear();
    },
    releaseAgentTicket(ticket: AgentSyncTicket | null): void {
      if (ticket !== null) this.finishAgentsSnapshot(ticket, null);
    },
    pendingAgentBufferCount(): number {
      return agentBuffers.size;
    },
    recordEvent(event: WsEvent): void {
      if (event.type !== "workspace_changed" && refreshBuffer !== null) {
        refreshBuffer.push(event);
      }
      if (event.type === "agent_status") {
        for (const buf of agentBuffers.values()) {
          buf.push(event.payload);
        }
      }
    },
  };
}
