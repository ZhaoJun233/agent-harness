import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AgentOsGoal, AgentOsProcess, StageMode } from "../types/agentOs";
import type { AgentSlotState } from "../types/protocol";
import {
  appendAttachedProcessSlot,
  buildAttachedProcessAlias,
  isAgentOsProcessId,
  resolveAttachedTerminalSlot,
} from "./agentOsTerminalSlot";

export interface UseAttachedProcessCliOptions {
  readonly workspaceId: string | null;
  readonly activeGoal: AgentOsGoal | null;
  readonly processes: readonly AgentOsProcess[];
  readonly visibleSlots: readonly AgentSlotState[];
  readonly aliases: Readonly<Record<string, string>>;
  readonly focusedAgentId: string;
  readonly setFocusedAgentId: (id: string) => void;
  readonly selectStageMode?: (mode: StageMode) => void;
  readonly cancelProcess?: (procId: string) => Promise<unknown>;
  readonly onHideSlot: (id: string) => void;
  readonly onKillSlot: (id: string) => void;
  readonly onKillAndCloseSlot: (id: string) => void;
}

export function useAttachedProcessCli(opts: UseAttachedProcessCliOptions) {
  const {
    workspaceId,
    activeGoal,
    processes,
    visibleSlots,
    aliases,
    focusedAgentId,
    setFocusedAgentId,
    selectStageMode,
    cancelProcess,
    onHideSlot,
    onKillSlot,
    onKillAndCloseSlot,
  } = opts;
  const [attachedProcessId, setAttachedProcessId] = useState<string | null>(null);
  const goalId = activeGoal?.goal_id ?? null;
  const fallbackSlotId = visibleSlots[0]?.agent_id ?? "agent-1";
  const prevScopeRef = useRef({ workspaceId, goalId });

  const attachedSlot = useMemo(
    () => resolveAttachedTerminalSlot(attachedProcessId, processes, activeGoal),
    [activeGoal, attachedProcessId, processes],
  );

  useEffect(() => {
    const prev = prevScopeRef.current;
    if (prev.workspaceId === workspaceId && prev.goalId === goalId) return;
    prevScopeRef.current = { workspaceId, goalId };
    setAttachedProcessId(null);
    if (isAgentOsProcessId(focusedAgentId)) setFocusedAgentId(fallbackSlotId);
  }, [fallbackSlotId, focusedAgentId, goalId, setFocusedAgentId, workspaceId]);

  useEffect(() => {
    if (attachedProcessId && !attachedSlot) {
      setAttachedProcessId(null);
      if (focusedAgentId === attachedProcessId) setFocusedAgentId(fallbackSlotId);
      return;
    }
    if (!attachedProcessId && isAgentOsProcessId(focusedAgentId)) {
      setFocusedAgentId(fallbackSlotId);
    }
  }, [attachedProcessId, attachedSlot, fallbackSlotId, focusedAgentId, setFocusedAgentId]);

  const terminalSlots = useMemo(
    () => appendAttachedProcessSlot(visibleSlots, attachedSlot),
    [attachedSlot, visibleSlots],
  );

  const terminalAliases = useMemo(() => {
    if (!attachedSlot) return aliases;
    return { ...buildAttachedProcessAlias(attachedSlot.agent_id, processes), ...aliases };
  }, [aliases, attachedSlot, processes]);

  const openCliFor = useCallback(
    (targetId?: string): void => {
      selectStageMode?.("cli");
      if (!targetId) return;
      if (isAgentOsProcessId(targetId)) {
        if (resolveAttachedTerminalSlot(targetId, processes, activeGoal)) {
          setAttachedProcessId(targetId);
          setFocusedAgentId(targetId);
        }
        return;
      }
      setFocusedAgentId(targetId);
    },
    [activeGoal, processes, selectStageMode, setFocusedAgentId],
  );

  const detachIfAttached = useCallback(
    (id: string): boolean => {
      if (id !== attachedProcessId) return false;
      setAttachedProcessId(null);
      if (focusedAgentId === id) setFocusedAgentId(fallbackSlotId);
      return true;
    },
    [attachedProcessId, fallbackSlotId, focusedAgentId, setFocusedAgentId],
  );

  const handleHideSlot = useCallback(
    (id: string): void => {
      if (!detachIfAttached(id)) onHideSlot(id);
    },
    [detachIfAttached, onHideSlot],
  );

  const handleKill = useCallback(
    (id: string): void => {
      if (isAgentOsProcessId(id)) void cancelProcess?.(id);
      else onKillSlot(id);
    },
    [cancelProcess, onKillSlot],
  );

  const handleKillAndClose = useCallback(
    (id: string): void => {
      if (isAgentOsProcessId(id)) {
        void cancelProcess?.(id);
        detachIfAttached(id);
        return;
      }
      onKillAndCloseSlot(id);
    },
    [cancelProcess, detachIfAttached, onKillAndCloseSlot],
  );

  return {
    terminalSlots,
    terminalAliases,
    openCliFor,
    handleHideSlot,
    handleKill,
    handleKillAndClose,
  };
}
