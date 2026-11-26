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

export function useWorktreeDiff(target: DiffDrawerTarget | null, onMutated: () => Promise<void>) {
  const api = useMemo(() => createApiClient(), []);
  const loadSeqRef = useRef(0);
  const mutationSeqRef = useRef(0);
  const openKeyRef = useRef<string | null>(null);
  const syncedWtRef = useRef<string | null>(null);
  const syncedTaskIdRef = useRef<string | null>(null);
  const [activeWorktreeId, setActiveWorktreeId] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<DrawerTab>("diff");
  const [parsedFiles, setParsedFiles] = useState<readonly ParsedDiffFile[]>([]);
  const [baseCommit, setBaseCommit] = useState<string | null>(null);
  const [logText, setLogText] = useState<string>("");
  const [loading, setLoading] = useState(false);
  const [actionBusy, setActionBusy] = useState(false);
  const [feedback, setFeedback] = useState<DrawerFeedback | null>(null);

  const targetKey = target?.key ?? null;
  const targetWorktreeId = target?.worktreeId ?? null;
  const targetTaskId = target?.taskId ?? null;
  const isOpen = target !== null;

  const loadData = useCallback(
    async (wtId: string | null, tId: string | null): Promise<void> => {
      const seq = ++loadSeqRef.current;
      setLoading(true);
      setFeedback(null);
      setParsedFiles([]);
      setBaseCommit(null);
      setLogText("");

      const [diffResult, logResult] = await Promise.allSettled([
        wtId ? api.getWorktreeDiff(wtId) : Promise.resolve(null),
        tId ? api.getTaskLog(tId) : Promise.resolve(null),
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
    [api],
  );

  const resetDrawer = useCallback((): void => {
    loadSeqRef.current += 1;
    mutationSeqRef.current += 1;
    setActiveWorktreeId(null);
    setParsedFiles([]);
    setBaseCommit(null);
    setLogText("");
    setFeedback(null);
    setLoading(false);
    setActionBusy(false);
  }, []);

  const clearWorktreeView = useCallback((): void => {
    loadSeqRef.current += 1;
    setLoading(false);
    setActiveWorktreeId(null);
    setParsedFiles([]);
    setBaseCommit(null);
  }, []);

  const handleClearWorktree = useCallback(
    (prevTaskId: string | null): void => {
      clearWorktreeView();
      if (targetTaskId === null) {
        setLogText("");
        return;
      }
      setActiveTab("log");
      if (prevTaskId !== targetTaskId) void loadData(null, targetTaskId);
    },
    [clearWorktreeView, loadData, targetTaskId],
  );

  const handleClearTask = useCallback((): void => {
    loadSeqRef.current += 1;
    setLoading(false);
    setLogText("");
    if (targetWorktreeId !== null) setActiveTab("diff");
  }, [targetWorktreeId]);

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
          mutationSeqRef.current += 1;
          setActionBusy(false);
          setActiveTab(targetWorktreeId ? "diff" : "log");
          break;
        case "reload_worktree":
          break;
        case "noop":
          return;
      }
      setActiveWorktreeId(targetWorktreeId);
      void loadData(targetWorktreeId, targetTaskId);
    },
    [handleClearTask, handleClearWorktree, loadData, resetDrawer, targetTaskId, targetWorktreeId],
  );

  useEffect(() => {
    const prevTaskId = syncedTaskIdRef.current;
    const prev: DrawerSyncSnapshot = {
      key: openKeyRef.current,
      worktreeId: syncedWtRef.current,
      taskId: prevTaskId,
    };
    const next: DrawerSyncSnapshot = {
      key: targetKey,
      worktreeId: targetWorktreeId,
      taskId: targetTaskId,
    };
    const action = decideDrawerSyncAction(prev, next);
    openKeyRef.current = targetKey;
    syncedWtRef.current = targetWorktreeId;
    syncedTaskIdRef.current = targetTaskId;
    if (action !== "noop") syncDrawerAction(action, prevTaskId);
  }, [syncDrawerAction, targetKey, targetTaskId, targetWorktreeId]);

  const reload = useCallback((): void => {
    if (!isOpen) return;
    void loadData(activeWorktreeId, targetTaskId);
  }, [activeWorktreeId, isOpen, loadData, targetTaskId]);

  const runMutation = useCallback(
    async (
      fn: (wtId: string) => Promise<DrawerFeedback>,
      fallbackError: string,
      onSuccess?: () => void,
    ): Promise<void> => {
      if (!activeWorktreeId) return;
      const mutSeq = ++mutationSeqRef.current;
      const isCurrent = () => mutSeq === mutationSeqRef.current;
      setActionBusy(true);
      setFeedback(null);
      try {
        const result = await fn(activeWorktreeId);
        if (!isCurrent()) return;
        onSuccess?.();
        setFeedback(result);
        await onMutated();
      } catch (err) {
        if (isCurrent()) setFeedback({ ok: false, text: formatErr(err, fallbackError) });
      } finally {
        if (isCurrent()) setActionBusy(false);
      }
    },
    [activeWorktreeId, onMutated],
  );

  const mergeWorktree = useCallback(
    () =>
      runMutation(async (wtId) => {
        const res = await api.mergeWorktree(wtId);
        return { ok: res.merged, text: res.detail };
      }, "合并失败"),
    [api, runMutation],
  );

  const removeWorktree = useCallback(
    () =>
      runMutation(
        async (wtId) => {
          await api.removeWorktree(wtId);
          return {
            ok: true,
            text:
              targetTaskId !== null ? "已安全清理隔离区，日志仍可完整查看。" : "已安全清理隔离区。",
          };
        },
        "清理隔离区失败",
        () => {
          clearWorktreeView();
          if (targetTaskId !== null) setActiveTab("log");
        },
      ),
    [api, clearWorktreeView, runMutation, targetTaskId],
  );

  return {
    activeWorktreeId,
    activeTab,
    setActiveTab,
    parsedFiles,
    baseCommit,
    logText,
    loading,
    actionBusy,
    feedback,
    reload,
    mergeWorktree,
    removeWorktree,
  };
}
