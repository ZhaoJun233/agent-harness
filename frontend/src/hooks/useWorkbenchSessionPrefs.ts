import { useCallback, useEffect, useRef, useState } from "react";
import type { CliPresetId, CliPresetStatus } from "../types/protocol";
import type { TaskFormMode } from "../types/requests";
import { formatSafeTerminalPathToken } from "../types/shellPath";
import type { InspectorRef } from "./useWorkbenchLayout";

export interface RenameTarget {
  readonly agentId: string;
  readonly surface: "sidebar" | "terminal";
}

export function useWorkbenchSessionPrefs(
  presets: readonly CliPresetStatus[],
  currentRepo: string | null,
) {
  const [selectedPreset, setSelectedPreset] = useState<CliPresetId>("shell");
  const userPickedPresetRef = useRef(false);
  const [customCmd, setCustomCmd] = useState("");
  const [paneCount, setPaneCount] = useState(2);
  const [autoFix, setAutoFix] = useState(true);
  const [focusedAgentId, setFocusedAgentId] = useState<string>("agent-1");
  const [expandedAgentId, setExpandedAgentId] = useState<string | null>(null);
  const [renameTarget, setRenameTarget] = useState<RenameTarget | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [taskFormMode, setTaskFormMode] = useState<TaskFormMode | null>(null);
  const [inspectorRef, setInspectorRef] = useState<InspectorRef | null>(null);
  const writersRef = useRef<Map<string, (text: string) => void>>(new Map());

  const registerWriter = useCallback(
    (agentId: string, writer: ((text: string) => void) | null): void => {
      if (writer) writersRef.current.set(agentId, writer);
      else writersRef.current.delete(agentId);
    },
    [],
  );

  const insertPathToTerminal = useCallback(
    (relPath: string): void => {
      const token = formatSafeTerminalPathToken(relPath);
      if (token === null) return;
      writersRef.current.get(focusedAgentId)?.(token);
    },
    [focusedAgentId],
  );

  useEffect(() => {
    if (userPickedPresetRef.current || presets.length === 0) return;
    const preferred = presets.find(
      (item) =>
        item.available &&
        (item.preset_id === "claude" || item.preset_id === "codex" || item.preset_id === "gemini"),
    );
    if (preferred) setSelectedPreset(preferred.preset_id);
  }, [presets]);

  const prevRepoRef = useRef<string | null>(null);
  useEffect(() => {
    if (prevRepoRef.current !== null && prevRepoRef.current !== currentRepo) {
      setInspectorRef(null);
      setTaskFormMode(null);
      setRenameTarget(null);
      setExpandedAgentId(null);
      setFocusedAgentId("agent-1");
    }
    prevRepoRef.current = currentRepo;
  }, [currentRepo]);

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
    setExpandedAgentId((prev) => (prev === agentId ? null : agentId));
    setFocusedAgentId(agentId);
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
  };
}

export type WorkbenchSessionPrefs = ReturnType<typeof useWorkbenchSessionPrefs>;
