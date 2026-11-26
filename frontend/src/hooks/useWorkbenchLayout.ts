import type { AgentSlotState, ApprovalRequest, CliPresetId, TaskSpec } from "../types/protocol";
import type { DiffDrawerTarget } from "./useWorktreeDiff";

export const SLOT_IDS = ["agent-1", "agent-2", "agent-3", "agent-4"] as const;

export type InspectorRef =
  | { readonly kind: "task"; readonly taskId: string }
  | { readonly kind: "agent"; readonly agentId: string };

export function isSlotBusy(slot: AgentSlotState): boolean {
  return (
    slot.status === "RUNNING" || slot.status === "WAITING_APPROVAL" || slot.status === "VERIFYING"
  );
}

export function upsertTask(tasks: readonly TaskSpec[], next: TaskSpec): readonly TaskSpec[] {
  const idx = tasks.findIndex((item) => item.task_id === next.task_id);
  if (idx === -1) return [...tasks, next];
  return tasks.map((item) => (item.task_id === next.task_id ? next : item));
}

export function upsertAgent(
  agents: readonly AgentSlotState[],
  next: AgentSlotState,
): readonly AgentSlotState[] {
  const idx = agents.findIndex((item) => item.agent_id === next.agent_id);
  if (idx === -1) return [...agents, next];
  return agents.map((item) => (item.agent_id === next.agent_id ? next : item));
}

export function upsertApproval(
  approvals: readonly ApprovalRequest[],
  next: ApprovalRequest,
): readonly ApprovalRequest[] {
  const idx = approvals.findIndex((item) => item.request_id === next.request_id);
  if (idx === -1) return [...approvals, next];
  return approvals.map((item) => (item.request_id === next.request_id ? next : item));
}

export function computeMinPaneCount(agents: readonly AgentSlotState[]): number {
  let needed = 1;
  for (let i = 0; i < SLOT_IDS.length; i += 1) {
    const id = SLOT_IDS[i];
    const slot = agents.find((item) => item.agent_id === id);
    if (slot && isSlotBusy(slot)) {
      needed = i + 1;
    }
  }
  return needed;
}

export function buildVisibleSlots(
  agents: readonly AgentSlotState[],
  paneCount: number,
  defaultPreset: CliPresetId,
): readonly AgentSlotState[] {
  const byId = new Map<string, AgentSlotState>(agents.map((item) => [item.agent_id, item]));
  const primaryIds = new Set<string>(SLOT_IDS.slice(0, paneCount));
  const primary: readonly AgentSlotState[] = SLOT_IDS.slice(0, paneCount).map(
    (id): AgentSlotState =>
      byId.get(id) ?? {
        agent_id: id,
        status: "IDLE",
        pid: null,
        current_task_id: null,
        preset_id: defaultPreset,
        worktree_id: null,
        worktree_path: null,
        last_error: null,
      },
  );
  const extras = agents.filter((item) => !primaryIds.has(item.agent_id) && isSlotBusy(item));
  return [...primary, ...extras];
}

export function resolveInspectorTarget(
  ref: InspectorRef | null,
  tasks: readonly TaskSpec[],
  agents: readonly AgentSlotState[],
): DiffDrawerTarget | null {
  if (!ref) return null;
  if (ref.kind === "task") {
    const task = tasks.find((item) => item.task_id === ref.taskId);
    if (!task) return null;
    return {
      key: `task:${task.task_id}`,
      worktreeId: task.worktree_id,
      taskId: task.task_id,
      title: `任务审查 · ${task.title}`,
    };
  }
  const slot = agents.find((item) => item.agent_id === ref.agentId);
  if (!slot) return null;
  return {
    key: `agent:${slot.agent_id}`,
    worktreeId: slot.worktree_id,
    taskId: slot.current_task_id,
    title: `工位审查 · ${slot.agent_id}`,
  };
}
