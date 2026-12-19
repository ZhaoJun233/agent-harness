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
  readonly stageMode?: StageMode;
  readonly workspaceId: string | null;
  readonly activeGoal: AgentOsGoal | null;
  readonly processes: readonly AgentOsProcess[];
  readonly visibleSlots: readonly AgentSlotState[];
  readonly aliases: Readonly<Record<string, string>>;
  readonly focusedAgentId: string;
  readonly manualFocusSeq?: number;
  readonly setFocusedAgentId: (id: string) => void;
  readonly selectStageMode?: (mode: StageMode) => void;
  readonly cancelProcess?: (procId: string) => Promise<unknown>;
  readonly onHideSlot: (id: string) => void;
  readonly onKillSlot: (id: string) => void;
  readonly onKillAndCloseSlot: (id: string) => void;
}

function shouldAutoFollowRoot(opts: {
  readonly entered: boolean;
  readonly prevRoot: string | null;
  readonly nextRoot: string;
  readonly attachedProcessId: string | null;
  readonly detachedIds: ReadonlySet<string>;
}): boolean {
  if (!opts.entered && opts.attachedProcessId === null) return true;
  if (opts.prevRoot === null || opts.prevRoot === opts.nextRoot) return false;
  if (opts.attachedProcessId === opts.prevRoot) return true;
  return opts.attachedProcessId === null && !opts.detachedIds.has(opts.prevRoot);
}

export function useAttachedProcessCli(opts: UseAttachedProcessCliOptions) {
  const {
    stageMode,
    workspaceId,
    activeGoal,
    processes,
    visibleSlots,
    aliases,
    focusedAgentId,
    manualFocusSeq = 0,
    setFocusedAgentId,
    selectStageMode,
    cancelProcess,
    onHideSlot,
    onKillSlot,
    onKillAndCloseSlot,
  } = opts;
  const [attachedProcessId, setAttachedProcessId] = useState<string | null>(null);
  const goalId = activeGoal?.goal_id ?? null;
  const rootProcessId = activeGoal?.root_process_id ?? null;
  const inTerminalView = stageMode === "cli" || stageMode === "split";
  const fallbackSlotId = visibleSlots[0]?.agent_id ?? "agent-1";

  const prevScopeRef = useRef({ workspaceId, goalId });
  const prevManualSeqRef = useRef(manualFocusSeq);
  const prevFocusedRef = useRef(focusedAgentId);
  const internalFocusTargetRef = useRef<string | null>(null);
  const enteredTerminalForGoalRef = useRef(false);
  const lastFollowedRootRef = useRef<string | null>(null);
  const userPinnedManualRef = useRef(false);
  const detachedIdsRef = useRef<Set<string>>(new Set());

  const setFocusedInternal = useCallback(
    (id: string): void => {
      internalFocusTargetRef.current = id;
      setFocusedAgentId(id);
    },
    [setFocusedAgentId],
  );

  const attachedSlot = useMemo(
    () => resolveAttachedTerminalSlot(attachedProcessId, processes, activeGoal),
    [activeGoal, attachedProcessId, processes],
  );

  useEffect(() => {
    const prev = prevScopeRef.current;
    const scopeChanged = prev.workspaceId !== workspaceId || prev.goalId !== goalId;
    if (scopeChanged) {
      prevScopeRef.current = { workspaceId, goalId };
      enteredTerminalForGoalRef.current = false;
      lastFollowedRootRef.current = null;
      userPinnedManualRef.current = false;
      detachedIdsRef.current.clear();
      setAttachedProcessId(null);
      if (isAgentOsProcessId(focusedAgentId)) setFocusedInternal(fallbackSlotId);
    }

    const manualSeqBumped = manualFocusSeq !== prevManualSeqRef.current;
    prevManualSeqRef.current = manualFocusSeq;
    const externalManualFocus =
      !scopeChanged &&
      focusedAgentId !== prevFocusedRef.current &&
      focusedAgentId !== internalFocusTargetRef.current &&
      !isAgentOsProcessId(focusedAgentId);
    prevFocusedRef.current = focusedAgentId;
    if (focusedAgentId === internalFocusTargetRef.current) {
      internalFocusTargetRef.current = null;
    }
    if (manualSeqBumped || externalManualFocus) {
      userPinnedManualRef.current = true;
      enteredTerminalForGoalRef.current = true;
    }
  }, [fallbackSlotId, focusedAgentId, goalId, manualFocusSeq, setFocusedInternal, workspaceId]);

  useEffect(() => {
    if (attachedProcessId && !attachedSlot) {
      setAttachedProcessId(null);
      if (focusedAgentId === attachedProcessId) setFocusedInternal(fallbackSlotId);
      return;
    }
    if (!attachedProcessId && isAgentOsProcessId(focusedAgentId)) {
      setFocusedInternal(fallbackSlotId);
    }
  }, [attachedProcessId, attachedSlot, fallbackSlotId, focusedAgentId, setFocusedInternal]);

  useEffect(() => {
    if (!inTerminalView || !goalId || !rootProcessId) return;
    if (userPinnedManualRef.current || detachedIdsRef.current.has(rootProcessId)) return;
    if (!resolveAttachedTerminalSlot(rootProcessId, processes, activeGoal)) return;

    const shouldFollow = shouldAutoFollowRoot({
      entered: enteredTerminalForGoalRef.current,
      prevRoot: lastFollowedRootRef.current,
      nextRoot: rootProcessId,
      attachedProcessId,
      detachedIds: detachedIdsRef.current,
    });
    if (!shouldFollow) return;
    enteredTerminalForGoalRef.current = true;
    lastFollowedRootRef.current = rootProcessId;
    setAttachedProcessId(rootProcessId);
    setFocusedInternal(rootProcessId);
  }, [
    activeGoal,
    attachedProcessId,
    goalId,
    inTerminalView,
    processes,
    rootProcessId,
    setFocusedInternal,
  ]);

  const terminalSlots = useMemo(
    () => appendAttachedProcessSlot(visibleSlots, attachedSlot),
    [attachedSlot, visibleSlots],
  );

  const terminalAliases = useMemo(() => {
    if (!attachedSlot) return aliases;
    return { ...buildAttachedProcessAlias(attachedSlot.agent_id, processes), ...aliases };
  }, [aliases, attachedSlot, processes]);

  const handleFocusSlot = useCallback(
    (id: string): void => {
      if (isAgentOsProcessId(id)) {
        userPinnedManualRef.current = false;
      } else {
        userPinnedManualRef.current = true;
      }
      setFocusedInternal(id);
    },
    [setFocusedInternal],
  );

  const openCliFor = useCallback(
    (targetId?: string): void => {
      selectStageMode?.("cli");
      if (!targetId) return;
      if (isAgentOsProcessId(targetId)) {
        if (resolveAttachedTerminalSlot(targetId, processes, activeGoal)) {
          userPinnedManualRef.current = false;
          detachedIdsRef.current.delete(targetId);
          enteredTerminalForGoalRef.current = true;
          if (targetId === activeGoal?.root_process_id) {
            lastFollowedRootRef.current = targetId;
          }
          setAttachedProcessId(targetId);
          setFocusedInternal(targetId);
        }
        return;
      }
      userPinnedManualRef.current = true;
      enteredTerminalForGoalRef.current = true;
      setFocusedInternal(targetId);
    },
    [activeGoal, processes, selectStageMode, setFocusedInternal],
  );

  const detachIfAttached = useCallback(
    (id: string): boolean => {
      if (id !== attachedProcessId) return false;
      detachedIdsRef.current.add(id);
      enteredTerminalForGoalRef.current = true;
      setAttachedProcessId(null);
      if (focusedAgentId === id) setFocusedInternal(fallbackSlotId);
      return true;
    },
    [attachedProcessId, fallbackSlotId, focusedAgentId, setFocusedInternal],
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
    handleFocusSlot,
    handleHideSlot,
    handleKill,
    handleKillAndClose,
  };
}
