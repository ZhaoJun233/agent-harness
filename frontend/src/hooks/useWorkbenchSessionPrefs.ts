import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { CliPresetId, CliPresetStatus } from "../types/protocol";
import type { TaskFormMode } from "../types/requests";
import { ensureSingleLineTerminalText, formatSafeTerminalPathToken } from "../types/shellPath";
import { makeTerminalKey } from "../types/workspaces";
import { type InspectorRef, SLOT_IDS } from "./useWorkbenchLayout";

export interface RenameTarget {
  readonly agentId: string;
  readonly surface: "sidebar" | "terminal";
}

export function useWorkbenchSessionPrefs(
  presets: readonly CliPresetStatus[],
  activeWorkspaceId: string | null,
  isAgentRunning?: (wsId: string, agentId: string) => boolean,
  onRevealAgent?: (agentId: string) => void,
) {
  const [selectedPreset, setSelectedPreset] = useState<CliPresetId>("shell");
  const userPickedPresetRef = useRef(false);
  const [customCmd, setCustomCmd] = useState("");
  const [paneCount, setLaunchPaneCount] = useState(2);
  const [previewPaneCount, setPreviewPaneCount] = useState(0);
  const [previewSlotId, setPreviewSlotId] = useState<string | null>(null);
  const [autoFix, setAutoFix] = useState(true);
  const [focusedAgentId, setFocusedAgentIdRaw] = useState<string>("agent-1");
  const [manualFocusSeq, setManualFocusSeq] = useState(0);
  const [expandedAgentId, setExpandedAgentId] = useState<string | null>(null);
  const [renameTarget, setRenameTarget] = useState<RenameTarget | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [taskFormMode, setTaskFormMode] = useState<TaskFormMode | null>(null);
  const [inspectorRef, setInspectorRef] = useState<InspectorRef | null>(null);
  const writersRef = useRef<Map<string, (text: string) => void>>(new Map());
  const activeWsIdRef = useRef<string | null>(activeWorkspaceId);
  activeWsIdRef.current = activeWorkspaceId;
  const focusedAgentIdRef = useRef<string>(focusedAgentId);
  focusedAgentIdRef.current = focusedAgentId;
  const isAgentRunningRef = useRef(isAgentRunning);
  isAgentRunningRef.current = isAgentRunning;
  const onRevealAgentRef = useRef(onRevealAgent);
  onRevealAgentRef.current = onRevealAgent;

  const setFocusedAgentId = useCallback((nextAgentId: string): void => {
    focusedAgentIdRef.current = nextAgentId;
    setFocusedAgentIdRaw(nextAgentId);
    setExpandedAgentId((prev) => (prev !== null && prev !== nextAgentId ? null : prev));
  }, []);

  const focusManualAgent = useCallback(
    (nextAgentId: string): void => {
      setManualFocusSeq((n) => n + 1);
      setFocusedAgentId(nextAgentId);
    },
    [setFocusedAgentId],
  );

  const revealAgent = useCallback(
    (agentId: string) => {
      const ids: readonly string[] = SLOT_IDS;
      setPreviewPaneCount(ids.indexOf(agentId) + 1);
      setPreviewSlotId(agentId);
      setManualFocusSeq((n) => n + 1);
      setFocusedAgentId(agentId);
      onRevealAgentRef.current?.(agentId);
    },
    [setFocusedAgentId],
  );

  const clearPreviewSlot = useCallback((): void => {
    setPreviewSlotId(null);
    setPreviewPaneCount(0);
  }, []);

  const setPaneCount = (count: number): void => {
    setPreviewPaneCount(0);
    setPreviewSlotId(null);
    setLaunchPaneCount(count);
  };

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
  useLayoutEffect(() => {
    if (prevWsIdRef.current !== null && prevWsIdRef.current !== activeWorkspaceId) {
      setPreviewPaneCount(0);
      setPreviewSlotId(null);
      setTaskFormMode(null);
      setExpandedAgentId(null);
      setInspectorRef(null);
      setRenameTarget(null);
      setFocusedAgentId("agent-1");
    }
    prevWsIdRef.current = activeWorkspaceId;
  }, [activeWorkspaceId, setFocusedAgentId]);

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
    previewPaneCount,
    previewSlotId,
    clearPreviewSlot,
    setPaneCount,
    autoFix,
    setAutoFix,
    focusedAgentId,
    manualFocusSeq,
    setFocusedAgentId,
    focusManualAgent,
    revealAgent,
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
