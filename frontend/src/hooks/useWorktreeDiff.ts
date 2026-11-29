import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ApiError, createApiClient } from "../services/apiClient";
import { type ParsedDiffFile, parseUnifiedDiff } from "../types/diff";
import {
  type DiffDrawerTarget,
  type DrawerFeedback,
  type DrawerSyncDecision,
  type DrawerSyncSnapshot,
  type DrawerTab,
  decideDrawerSyncAction,
  summarizeSettledResults,
} from "../types/diffPath";
import { useWorktreeMutations } from "./useWorktreeMutations";

export {
  type DiffDrawerTarget,
  type DrawerFeedback,
  type DrawerSyncDecision,
  type DrawerSyncSnapshot,
  type DrawerTab,
  decideDrawerSyncAction,
};

const formatErr = (reason: unknown, fb: string) =>
  reason instanceof ApiError ? reason.message : fb;

export function useWorktreeDiff(
  workspaceId: string | null,
  target: DiffDrawerTarget | null,
  onMutated: () => Promise<void>,
  onTabFallback?: (tab: DrawerTab) => void,
) {
  const api = useMemo(() => createApiClient(), []);
  const loadSeqRef = useRef(0);
  const openKeyRef = useRef<string | null>(null);
  const syncedWtRef = useRef<string | null>(null);
  const syncedTaskIdRef = useRef<string | null>(null);
  const syncedWsIdRef = useRef<string | null>(workspaceId);
  const onTabFallbackRef = useRef(onTabFallback);
  onTabFallbackRef.current = onTabFallback;
  const [activeWorktreeId, setActiveWorktreeId] = useState<string | null>(null);
  const [activeTab, setActiveTabState] = useState<DrawerTab>("diff");
  const [parsedFiles, setParsedFiles] = useState<readonly ParsedDiffFile[]>([]);
  const [baseCommit, setBaseCommit] = useState<string | null>(null);
  const [logText, setLogText] = useState<string>("");
  const [loading, setLoading] = useState(false);

  const notifyTabFallback = useCallback((tab: DrawerTab): void => {
    setActiveTabState(tab);
    onTabFallbackRef.current?.(tab);
  }, []);

  const targetKey = target?.key ?? null;
  const targetWorktreeId = target?.worktreeId ?? null;
  const targetTaskId = target?.taskId ?? null;
  const isOpen = target !== null;

  const clearWorktreeView = useCallback((): void => {
    loadSeqRef.current += 1;
    setLoading(false);
    setActiveWorktreeId(null);
    setParsedFiles([]);
    setBaseCommit(null);
  }, []);

  const mutations = useWorktreeMutations({
    api,
    workspaceId,
    activeWorktreeId,
    targetTaskId,
    onMutated,
    clearWorktreeView,
    setActiveTab: notifyTabFallback,
  });
  const { setFeedback, resetMutations, bumpMutationEpoch } = mutations;

  const loadData = useCallback(
    async (wtId: string | null, tId: string | null): Promise<void> => {
      if (!workspaceId) return;
      const seq = ++loadSeqRef.current;
      setLoading(true);
      setFeedback(null);
      setParsedFiles([]);
      setBaseCommit(null);
      setLogText("");

      const [diffResult, logResult] = await Promise.allSettled([
        wtId ? api.getWorktreeDiff(workspaceId, wtId) : Promise.resolve(null),
        tId ? api.getTaskLog(workspaceId, tId) : Promise.resolve(null),
      ]);
      if (seq !== loadSeqRef.current) return;

      const summary = summarizeSettledResults(
        diffResult,
        logResult,
        (v) => ({ baseCommit: v.base_commit, files: parseUnifiedDiff(v.diff, v.files) }),
        (v) => v.log,
        formatErr,
      );
      setBaseCommit(summary.baseCommit);
      setParsedFiles(summary.files);
      setLogText(summary.log);
      if (summary.errorText) {
        setFeedback({ ok: false, text: summary.errorText });
      }
      setLoading(false);
    },
    [api, setFeedback, workspaceId],
  );

  const resetDrawer = useCallback((): void => {
    loadSeqRef.current += 1;
    resetMutations();
    setActiveWorktreeId(null);
    setParsedFiles([]);
    setBaseCommit(null);
    setLogText("");
    setLoading(false);
  }, [resetMutations]);

  const handleClearWorktree = useCallback(
    (prevTaskId: string | null): void => {
      clearWorktreeView();
      if (targetTaskId === null) {
        setLogText("");
        notifyTabFallback("log");
        return;
      }
      notifyTabFallback("log");
      if (prevTaskId !== targetTaskId) void loadData(null, targetTaskId);
    },
    [clearWorktreeView, loadData, notifyTabFallback, targetTaskId],
  );

  const handleClearTask = useCallback((): void => {
    loadSeqRef.current += 1;
    setLoading(false);
    setLogText("");
    if (targetWorktreeId !== null) notifyTabFallback("diff");
  }, [notifyTabFallback, targetWorktreeId]);

  const syncDrawerAction = useCallback(
    (action: DrawerSyncDecision, prevTaskId: string | null): void => {
      switch (action) {
        case "reset":
          resetDrawer();
          return;
        case "clear_worktree":
          handleClearWorktree(prevTaskId);
          return;
        case "clear_task":
          handleClearTask();
          return;
        case "load_new":
          bumpMutationEpoch();
          notifyTabFallback(targetWorktreeId ? "diff" : "log");
          break;
        case "reload_worktree":
          bumpMutationEpoch();
          break;
        case "noop":
          return;
      }
      setActiveWorktreeId(targetWorktreeId);
      void loadData(targetWorktreeId, targetTaskId);
    },
    [
      bumpMutationEpoch,
      handleClearTask,
      handleClearWorktree,
      loadData,
      notifyTabFallback,
      resetDrawer,
      targetTaskId,
      targetWorktreeId,
    ],
  );

  useEffect(() => {
    const wsChanged = syncedWsIdRef.current !== workspaceId;
    if (wsChanged) {
      syncedWsIdRef.current = workspaceId;
      openKeyRef.current = null;
      syncedWtRef.current = null;
      syncedTaskIdRef.current = null;
      resetDrawer();
    }
    const prevTaskId = syncedTaskIdRef.current;
    const prev: DrawerSyncSnapshot = {
      key: openKeyRef.current,
      worktreeId: syncedWtRef.current,
      taskId: prevTaskId,
    };
    const next: DrawerSyncSnapshot = {
      key: workspaceId ? targetKey : null,
      worktreeId: workspaceId ? targetWorktreeId : null,
      taskId: workspaceId ? targetTaskId : null,
    };
    const action = decideDrawerSyncAction(prev, next);
    openKeyRef.current = next.key;
    syncedWtRef.current = next.worktreeId;
    syncedTaskIdRef.current = next.taskId;
    if (action !== "noop") syncDrawerAction(action, prevTaskId);
  }, [resetDrawer, syncDrawerAction, targetKey, targetTaskId, targetWorktreeId, workspaceId]);

  const reload = useCallback((): void => {
    if (!isOpen) return;
    void loadData(activeWorktreeId, targetTaskId);
  }, [activeWorktreeId, isOpen, loadData, targetTaskId]);

  return {
    activeWorktreeId,
    activeTab,
    setActiveTab: setActiveTabState,
    parsedFiles,
    baseCommit,
    logText,
    loading,
    actionBusy: mutations.actionBusy,
    feedback: mutations.feedback,
    reload,
    mergeWorktree: mutations.mergeWorktree,
    removeWorktree: mutations.removeWorktree,
  };
}
