import type { AgentOsGoal, AgentOsProcess } from "../types/agentOs";
import type { AgentSlotState, AgentStatus, CliPresetId } from "../types/protocol";

const PROC_ID_RE = /^proc-[a-zA-Z0-9_-]+$/;
const VALID_PRESETS = new Set<string>(["claude", "codex", "gemini", "shell", "custom"]);

export function isAgentOsProcessId(id: string | null | undefined): id is string {
  return typeof id === "string" && PROC_ID_RE.test(id);
}

function toPresetId(raw: string | null | undefined): CliPresetId {
  return raw && VALID_PRESETS.has(raw) ? (raw as CliPresetId) : "custom";
}

function toSlotStatus(state: AgentOsProcess["state"]): AgentStatus {
  if (state === "RUNNING" || state === "STARTING") return "RUNNING";
  if (state === "WAITING_APPROVAL" || state === "WAITING_INPUT" || state === "PAUSED") {
    return "WAITING_APPROVAL";
  }
  if (state === "FAILED") return "FAILED";
  return "STOPPED";
}

function isLiveProcessState(state: AgentOsProcess["state"]): boolean {
  return (
    state === "STARTING" ||
    state === "RUNNING" ||
    state === "PAUSED" ||
    state === "WAITING_APPROVAL" ||
    state === "WAITING_INPUT"
  );
}

function processToTerminalSlot(proc: AgentOsProcess): AgentSlotState {
  return {
    agent_id: proc.process_id,
    status: toSlotStatus(proc.state),
    pid: isLiveProcessState(proc.state) ? 1 : null,
    current_task_id: null,
    preset_id: toPresetId(proc.preset_id),
    worktree_id: proc.worktree_path ? proc.process_id : null,
    worktree_path: proc.worktree_path,
    last_error: null,
  };
}

export function resolveAttachedTerminalSlot(
  attachedProcessId: string | null | undefined,
  processes: readonly AgentOsProcess[],
  activeGoal: AgentOsGoal | null,
): AgentSlotState | null {
  if (!attachedProcessId) return null;
  const matched = processes.find((p) => p.process_id === attachedProcessId);
  if (matched) return processToTerminalSlot(matched);
  if (activeGoal && activeGoal.root_process_id === attachedProcessId) {
    return {
      agent_id: attachedProcessId,
      status: activeGoal.state === "WAITING_APPROVAL" ? "WAITING_APPROVAL" : "RUNNING",
      pid: 1,
      current_task_id: null,
      preset_id: "custom",
      worktree_id: null,
      worktree_path: null,
      last_error: null,
    };
  }
  return null;
}

export function appendAttachedProcessSlot(
  visibleSlots: readonly AgentSlotState[],
  attachedSlot: AgentSlotState | null,
): readonly AgentSlotState[] {
  if (!attachedSlot || visibleSlots.some((s) => s.agent_id === attachedSlot.agent_id)) {
    return visibleSlots;
  }
  return [...visibleSlots, attachedSlot];
}

export function buildAttachedProcessAlias(
  attachedProcessId: string | null | undefined,
  processes: readonly AgentOsProcess[],
): Readonly<Record<string, string>> {
  if (!attachedProcessId) return {};
  const proc = processes.find((p) => p.process_id === attachedProcessId);
  if (!proc) return { [attachedProcessId]: `root · ${attachedProcessId}` };
  return { [proc.process_id]: `${proc.kind} · ${proc.process_id}` };
}
