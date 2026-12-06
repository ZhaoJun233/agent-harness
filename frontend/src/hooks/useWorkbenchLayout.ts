import type { AgentSlotState, ApprovalRequest, CliPresetId, TaskSpec } from "../types/protocol";
import type { TerminalViewMode } from "./useLayoutPreferences";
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

export function clampTerminalFontSize(size: number): number {
  if (!Number.isFinite(size)) return 13;
  return Math.min(16, Math.max(11, Math.round(size)));
}

export function isSlotVisibleInWorkspace(
  slotId: string,
  options: {
    readonly viewMode: TerminalViewMode;
    readonly expandedAgentId: string | null;
    readonly focusedAgentId: string;
    readonly forceTabs: boolean;
  },
): boolean {
  if (options.forceTabs || options.viewMode === "tabs") {
    return slotId === options.focusedAgentId;
  }
  if (options.expandedAgentId !== null) {
    return slotId === options.expandedAgentId;
  }
  return true;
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
  approvalAgent?: string,
  focusedAgent?: string,
): readonly AgentSlotState[] {
  const byId = new Map<string, AgentSlotState>(agents.map((item) => [item.agent_id, item]));
  const primaryIds = SLOT_IDS.slice(0, paneCount);
  const primary: readonly AgentSlotState[] = primaryIds.map(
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
  const extras = agents.filter(
    (item) =>
      !primaryIds.some((id) => id === item.agent_id) &&
      (isSlotBusy(item) ||
        (item.agent_id === approvalAgent && !SLOT_IDS.some((id) => id === approvalAgent))),
  );
  const slots = [...primary, ...extras];
  if (slots.length <= SLOT_IDS.length) return slots;
  const priority = (slot: AgentSlotState) =>
    slot.agent_id === approvalAgent || slot.agent_id === focusedAgent
      ? 2
      : Number(isSlotBusy(slot));
  const selected = new Set(
    [...slots].sort((a, b) => priority(b) - priority(a)).slice(0, SLOT_IDS.length),
  );
  return slots.filter((slot) => selected.has(slot));
}

function makeIdleSlot(agentId: string, defaultPreset: CliPresetId): AgentSlotState {
  return {
    agent_id: agentId,
    status: "IDLE",
    pid: null,
    current_task_id: null,
    preset_id: defaultPreset,
    worktree_id: null,
    worktree_path: null,
    last_error: null,
  };
}

export function buildOpenSlots(opts: {
  readonly agents: readonly AgentSlotState[];
  readonly openSlotIds: readonly string[];
  readonly defaultPreset: CliPresetId;
  readonly previewSlotId?: string | null;
  readonly approvalAgent?: string;
  readonly focusedAgent?: string;
}): readonly AgentSlotState[] {
  const byId = new Map<string, AgentSlotState>(opts.agents.map((item) => [item.agent_id, item]));
  const ids = Array.from(new Set(opts.openSlotIds));
  if (opts.previewSlotId && !ids.includes(opts.previewSlotId)) ids.push(opts.previewSlotId);
  const base: readonly AgentSlotState[] = ids.map(
    (id): AgentSlotState => byId.get(id) ?? makeIdleSlot(id, opts.defaultPreset),
  );
  const extras = opts.agents.filter(
    (item) =>
      !ids.includes(item.agent_id) &&
      !SLOT_IDS.some((id) => id === item.agent_id) &&
      (isSlotBusy(item) || item.agent_id === opts.approvalAgent),
  );
  const slots = [...base, ...extras];
  if (slots.length <= SLOT_IDS.length) return slots;
  const priority = (slot: AgentSlotState) =>
    slot.agent_id === opts.approvalAgent || slot.agent_id === opts.focusedAgent
      ? 2
      : Number(isSlotBusy(slot));
  const selected = new Set(
    [...slots].sort((a, b) => priority(b) - priority(a)).slice(0, SLOT_IDS.length),
  );
  return slots.filter((slot) => selected.has(slot));
}

export function mergeSidebarSlots(
  activeSlots: readonly AgentSlotState[],
  allAgents: readonly AgentSlotState[],
): readonly AgentSlotState[] {
  const byId = new Map<string, AgentSlotState>();
  for (const slot of activeSlots) byId.set(slot.agent_id, slot);
  for (const agent of allAgents) {
    if (!byId.has(agent.agent_id) && isSlotBusy(agent)) byId.set(agent.agent_id, agent);
  }
  const ordered: AgentSlotState[] = [];
  for (const id of SLOT_IDS) {
    const slot = byId.get(id);
    if (slot) {
      ordered.push(slot);
      byId.delete(id);
    }
  }
  for (const slot of byId.values()) ordered.push(slot);
  return ordered;
}

export function isSlotHiddenRunning(
  slot: AgentSlotState,
  opts: {
    readonly isActiveWorkspace: boolean;
    readonly terminalOpen: boolean;
    readonly openSlotIds: readonly string[];
  },
): boolean {
  if (!isSlotBusy(slot)) return false;
  return (
    (opts.isActiveWorkspace && !opts.terminalOpen) || !opts.openSlotIds.includes(slot.agent_id)
  );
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
      agentId: task.assigned_agent_id,
      taskStatus: task.status,
      title: `任务审查 · ${task.title}`,
    };
  }
  const slot = agents.find((item) => item.agent_id === ref.agentId);
  if (!slot) return null;
  const linkedTask = slot.current_task_id
    ? tasks.find((t) => t.task_id === slot.current_task_id)
    : undefined;
  return {
    key: `agent:${slot.agent_id}`,
    worktreeId: slot.worktree_id,
    taskId: slot.current_task_id,
    agentId: slot.agent_id,
    taskStatus: linkedTask?.status ?? null,
    title: `工位审查 · ${slot.agent_id}`,
  };
}
