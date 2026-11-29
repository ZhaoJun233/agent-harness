import { useCallback, useEffect, useRef, useState } from "react";
import type { CliPresetId, CliPresetStatus } from "../types/protocol";
import type { TaskFormMode } from "../types/requests";
import { ensureSingleLineTerminalText, formatSafeTerminalPathToken } from "../types/shellPath";
import { makeTerminalKey } from "../types/workspaces";
import type { InspectorRef } from "./useWorkbenchLayout";

export interface RenameTarget {
  readonly agentId: string;
  readonly surface: "sidebar" | "terminal";
}

export interface PendingWorkspaceTransition {
  readonly targetWsId: string;
  readonly agentId?: string;
  readonly inspectorRef?: InspectorRef;
  readonly renameTarget?: RenameTarget;
}

export function useWorkbenchSessionPrefs(
  presets: readonly CliPresetStatus[],
  activeWorkspaceId: string | null,
  isAgentRunning?: (wsId: string, agentId: string) => boolean,
) {
  const [selectedPreset, setSelectedPreset] = useState<CliPresetId>("shell");
  const userPickedPresetRef = useRef(false);
  const [customCmd, setCustomCmd] = useState("");
  const [paneCount, setPaneCount] = useState(2);
  const [autoFix, setAutoFix] = useState(true);
  const [focusedAgentId, setFocusedAgentIdRaw] = useState<string>("agent-1");
  const [expandedAgentId, setExpandedAgentId] = useState<string | null>(null);
  const [renameTarget, setRenameTarget] = useState<RenameTarget | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [taskFormMode, setTaskFormMode] = useState<TaskFormMode | null>(null);
  const [inspectorRef, setInspectorRef] = useState<InspectorRef | null>(null);
  const writersRef = useRef<Map<string, (text: string) => void>>(new Map());
  const pendingTransitionRef = useRef<PendingWorkspaceTransition | null>(null);
  const activeWsIdRef = useRef<string | null>(activeWorkspaceId);
  activeWsIdRef.current = activeWorkspaceId;
  const focusedAgentIdRef = useRef<string>(focusedAgentId);
  focusedAgentIdRef.current = focusedAgentId;
  const isAgentRunningRef = useRef(isAgentRunning);
  isAgentRunningRef.current = isAgentRunning;

  const setFocusedAgentId = useCallback((nextAgentId: string): void => {
    focusedAgentIdRef.current = nextAgentId;
    setFocusedAgentIdRaw(nextAgentId);
    setExpandedAgentId((prev) => (prev !== null && prev !== nextAgentId ? null : prev));
  }, []);

  const registerWriter = useCallback(
    (terminalKey: string, writer: ((text: string) => void) | null): void => {
      if (writer) writersRef.current.set(terminalKey, writer);
      else writersRef.current.delete(terminalKey);
    },
    [],
  );

  const insertPathToTerminal = useCallback((relPath: string): void => {
    const wsId = activeWsIdRef.current;
    if (!wsId) return;
    const token = formatSafeTerminalPathToken(relPath);
    if (token === null) return;
    writersRef.current.get(makeTerminalKey(wsId, focusedAgentIdRef.current))?.(token);
  }, []);

  const insertSnippetToTerminal = useCallback((rawText: string): boolean => {
    const wsId = activeWsIdRef.current;
    if (!wsId) return false;
    const safe = ensureSingleLineTerminalText(rawText);
    if (safe === null) return false;
    const agentId = focusedAgentIdRef.current;
    const writer = writersRef.current.get(makeTerminalKey(wsId, agentId));
    if (!writer) return false;
    if (isAgentRunningRef.current && !isAgentRunningRef.current(wsId, agentId)) {
      return false;
    }
    writer(safe);
    return true;
  }, []);

  useEffect(() => {
    if (userPickedPresetRef.current || presets.length === 0) return;
    const preferred = presets.find(
      (item) =>
        item.available &&
        (item.preset_id === "claude" || item.preset_id === "codex" || item.preset_id === "gemini"),
    );
    if (preferred) setSelectedPreset(preferred.preset_id);
  }, [presets]);

  const prevWsIdRef = useRef<string | null>(null);
  useEffect(() => {
    if (prevWsIdRef.current !== null && prevWsIdRef.current !== activeWorkspaceId) {
      const pending = pendingTransitionRef.current;
      const matched = pending && pending.targetWsId === activeWorkspaceId ? pending : null;
      pendingTransitionRef.current = null;
      const nextFocused = matched?.agentId ?? "agent-1";
      focusedAgentIdRef.current = nextFocused;
      setTaskFormMode(null);
      setExpandedAgentId(null);
      setInspectorRef(matched?.inspectorRef ?? null);
      setRenameTarget(matched?.renameTarget ?? null);
      setFocusedAgentIdRaw(nextFocused);
    }
    prevWsIdRef.current = activeWorkspaceId;
  }, [activeWorkspaceId]);

  const queueWorkspaceTransition = useCallback((next: PendingWorkspaceTransition): void => {
    pendingTransitionRef.current = next;
  }, []);

  const startRename = useCallback((agentId: string, surface: "sidebar" | "terminal"): void => {
    setRenameTarget({ agentId, surface });
  }, []);

  const cancelRename = useCallback((): void => {
    setRenameTarget(null);
  }, []);

  const selectPreset = useCallback((id: CliPresetId): void => {
    userPickedPresetRef.current = true;
    setSelectedPreset(id);
  }, []);

  const toggleExpandPane = useCallback((agentId: string): void => {
    focusedAgentIdRef.current = agentId;
    setExpandedAgentId((prev) => (prev === agentId ? null : agentId));
    setFocusedAgentIdRaw(agentId);
  }, []);

  return {
    selectedPreset,
    selectPreset,
    customCmd,
    setCustomCmd,
    paneCount,
    setPaneCount,
    autoFix,
    setAutoFix,
    focusedAgentId,
    setFocusedAgentId,
    queueWorkspaceTransition,
    expandedAgentId,
    toggleExpandPane,
    renameTarget,
    startRename,
    cancelRename,
    pickerOpen,
    setPickerOpen,
    taskFormMode,
    setTaskFormMode,
    inspectorRef,
    setInspectorRef,
    registerWriter,
    insertPathToTerminal,
    insertSnippetToTerminal,
  };
}

export type WorkbenchSessionPrefs = ReturnType<typeof useWorkbenchSessionPrefs>;
