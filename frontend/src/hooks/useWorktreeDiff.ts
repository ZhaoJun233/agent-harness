import { useCallback, useEffect, useMemo, useState } from "react";
import { ApiError, createApiClient } from "../services/apiClient";
import { type ParsedDiffFile, parseUnifiedDiff } from "../types/diff";

export interface DiffDrawerTarget {
  readonly worktreeId: string | null;
  readonly taskId: string | null;
  readonly title: string;
}

export type DrawerTab = "diff" | "log";

export function useWorktreeDiff(target: DiffDrawerTarget | null, onMutated: () => Promise<void>) {
  const api = useMemo(() => createApiClient(), []);
  const [activeWorktreeId, setActiveWorktreeId] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<DrawerTab>("diff");
  const [parsedFiles, setParsedFiles] = useState<readonly ParsedDiffFile[]>([]);
  const [baseCommit, setBaseCommit] = useState<string | null>(null);
  const [logText, setLogText] = useState<string>("");
  const [loading, setLoading] = useState(false);
  const [actionBusy, setActionBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ readonly ok: boolean; readonly text: string } | null>(
    null,
  );

  const loadData = useCallback(
    async (wtId: string | null, tId: string | null): Promise<void> => {
      setLoading(true);
      setFeedback(null);
      try {
        const diffPromise = wtId ? api.getWorktreeDiff(wtId) : Promise.resolve(null);
        const logPromise = tId ? api.getTaskLog(tId) : Promise.resolve(null);
        const [diffRes, logRes] = await Promise.all([diffPromise, logPromise]);
        if (diffRes) {
          setBaseCommit(diffRes.base_commit);
          setParsedFiles(parseUnifiedDiff(diffRes.diff, diffRes.files));
        } else {
          setBaseCommit(null);
          setParsedFiles([]);
        }
        setLogText(logRes ? logRes.log : "");
      } catch (err) {
        const msg = err instanceof ApiError ? err.message : "加载变更与日志失败";
        setFeedback({ ok: false, text: msg });
      } finally {
        setLoading(false);
      }
    },
    [api],
  );

  useEffect(() => {
    if (!target) {
      setActiveWorktreeId(null);
      setParsedFiles([]);
      setLogText("");
      setFeedback(null);
      return;
    }
    setActiveWorktreeId(target.worktreeId);
    setActiveTab(target.worktreeId ? "diff" : "log");
    void loadData(target.worktreeId, target.taskId);
  }, [loadData, target]);

  const reload = useCallback((): void => {
    if (!target) return;
    void loadData(activeWorktreeId, target.taskId);
  }, [activeWorktreeId, loadData, target]);

  const mergeWorktree = useCallback(async (): Promise<void> => {
    if (!activeWorktreeId) return;
    setActionBusy(true);
    setFeedback(null);
    try {
      const res = await api.mergeWorktree(activeWorktreeId);
      setFeedback({ ok: res.merged, text: res.detail });
      await onMutated();
    } catch (err) {
      const msg = err instanceof ApiError ? err.message : "合并失败";
      setFeedback({ ok: false, text: msg });
    } finally {
      setActionBusy(false);
    }
  }, [activeWorktreeId, api, onMutated]);

  const removeWorktree = useCallback(async (): Promise<void> => {
    if (!activeWorktreeId) return;
    setActionBusy(true);
    setFeedback(null);
    try {
      await api.removeWorktree(activeWorktreeId);
      setActiveWorktreeId(null);
      setParsedFiles([]);
      setBaseCommit(null);
      setActiveTab("log");
      setFeedback({ ok: true, text: "已安全清理隔离区，日志仍可完整查看。" });
      await onMutated();
    } catch (err) {
      const msg = err instanceof ApiError ? err.message : "清理隔离区失败";
      setFeedback({ ok: false, text: msg });
    } finally {
      setActionBusy(false);
    }
  }, [activeWorktreeId, api, onMutated]);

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
