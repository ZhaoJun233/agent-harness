import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ApiError, createApiClient } from "../services/apiClient";
import { type ParsedDiffFile, parseUnifiedDiff } from "../types/diff";
import type { TaskLogResponse, WorktreeDiffResponse } from "../types/requests";

export interface DiffDrawerTarget {
  readonly worktreeId: string | null;
  readonly taskId: string | null;
  readonly title: string;
}

export type DrawerTab = "diff" | "log";
export type DrawerFeedback = { readonly ok: boolean; readonly text: string };

function formatLoadError(err: unknown, fallback: string): string {
  return err instanceof ApiError ? err.message : fallback;
}

function summarizeLoadResults(
  diffResult: PromiseSettledResult<WorktreeDiffResponse | null>,
  logResult: PromiseSettledResult<TaskLogResponse | null>,
): {
  readonly baseCommit: string | null;
  readonly files: readonly ParsedDiffFile[];
  readonly log: string;
  readonly errorText: string | null;
} {
  const errors: string[] = [];
  let baseCommit: string | null = null;
  let files: readonly ParsedDiffFile[] = [];
  let log = "";

  if (diffResult.status === "fulfilled" && diffResult.value) {
    baseCommit = diffResult.value.base_commit;
    files = parseUnifiedDiff(diffResult.value.diff, diffResult.value.files);
  } else if (diffResult.status === "rejected") {
    errors.push(`Diff: ${formatLoadError(diffResult.reason, "加载变更失败")}`);
  }

  if (logResult.status === "fulfilled" && logResult.value) {
    log = logResult.value.log;
  } else if (logResult.status === "rejected") {
    errors.push(`日志: ${formatLoadError(logResult.reason, "加载日志失败")}`);
  }

  return { baseCommit, files, log, errorText: errors.length > 0 ? errors.join("；") : null };
}

export function useWorktreeDiff(target: DiffDrawerTarget | null, onMutated: () => Promise<void>) {
  const api = useMemo(() => createApiClient(), []);
  const reqSeqRef = useRef(0);
  const [activeWorktreeId, setActiveWorktreeId] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<DrawerTab>("diff");
  const [parsedFiles, setParsedFiles] = useState<readonly ParsedDiffFile[]>([]);
  const [baseCommit, setBaseCommit] = useState<string | null>(null);
  const [logText, setLogText] = useState<string>("");
  const [loading, setLoading] = useState(false);
  const [actionBusy, setActionBusy] = useState(false);
  const [feedback, setFeedback] = useState<DrawerFeedback | null>(null);

  const targetWorktreeId = target?.worktreeId ?? null;
  const targetTaskId = target?.taskId ?? null;
  const isOpen = target !== null;

  const loadData = useCallback(
    async (wtId: string | null, tId: string | null): Promise<void> => {
      const seq = ++reqSeqRef.current;
      setLoading(true);
      setFeedback(null);
      setParsedFiles([]);
      setBaseCommit(null);
      setLogText("");

      const [diffResult, logResult] = await Promise.allSettled([
        wtId ? api.getWorktreeDiff(wtId) : Promise.resolve(null),
        tId ? api.getTaskLog(tId) : Promise.resolve(null),
      ]);
      if (seq !== reqSeqRef.current) return;

      const summary = summarizeLoadResults(diffResult, logResult);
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

  useEffect(() => {
    if (!isOpen) {
      reqSeqRef.current += 1;
      setActiveWorktreeId(null);
      setParsedFiles([]);
      setBaseCommit(null);
      setLogText("");
      setFeedback(null);
      setLoading(false);
      setActionBusy(false);
      return;
    }
    setActiveWorktreeId(targetWorktreeId);
    setActiveTab(targetWorktreeId ? "diff" : "log");
    void loadData(targetWorktreeId, targetTaskId);
  }, [isOpen, loadData, targetTaskId, targetWorktreeId]);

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
      const seq = reqSeqRef.current;
      setActionBusy(true);
      setFeedback(null);
      try {
        const result = await fn(activeWorktreeId);
        if (seq !== reqSeqRef.current) return;
        onSuccess?.();
        setFeedback(result);
        await onMutated();
      } catch (err) {
        if (seq === reqSeqRef.current) {
          setFeedback({ ok: false, text: formatLoadError(err, fallbackError) });
        }
      } finally {
        if (seq === reqSeqRef.current) setActionBusy(false);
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
          return { ok: true, text: "已安全清理隔离区，日志仍可完整查看。" };
        },
        "清理隔离区失败",
        () => {
          setActiveWorktreeId(null);
          setParsedFiles([]);
          setBaseCommit(null);
          if (targetTaskId !== null) setActiveTab("log");
        },
      ),
    [api, runMutation, targetTaskId],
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
