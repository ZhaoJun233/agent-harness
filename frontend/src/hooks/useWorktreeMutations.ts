import { useCallback, useRef, useState } from "react";
import { ApiError, type HarnessApiClient } from "../services/apiClient";
import type { DrawerFeedback, DrawerTab } from "../types/diffPath";

export interface UseWorktreeMutationsOptions {
  readonly api: HarnessApiClient;
  readonly activeWorktreeId: string | null;
  readonly targetTaskId: string | null;
  readonly onMutated: () => Promise<void>;
  readonly clearWorktreeView: () => void;
  readonly setActiveTab: (tab: DrawerTab) => void;
}

const formatErr = (reason: unknown, fb: string): string =>
  reason instanceof ApiError ? reason.message : fb;

export function useWorktreeMutations(options: UseWorktreeMutationsOptions) {
  const { api, activeWorktreeId, targetTaskId, onMutated, clearWorktreeView, setActiveTab } =
    options;
  const mutationSeqRef = useRef(0);
  const [actionBusy, setActionBusy] = useState(false);
  const [feedback, setFeedback] = useState<DrawerFeedback | null>(null);

  const resetMutations = useCallback((): void => {
    mutationSeqRef.current += 1;
    setFeedback(null);
    setActionBusy(false);
  }, []);

  const bumpMutationEpoch = useCallback((): void => {
    mutationSeqRef.current += 1;
    setActionBusy(false);
  }, []);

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
          setActiveTab("log");
        },
      ),
    [api, clearWorktreeView, runMutation, setActiveTab, targetTaskId],
  );

  return {
    actionBusy,
    feedback,
    setFeedback,
    resetMutations,
    bumpMutationEpoch,
    mergeWorktree,
    removeWorktree,
  };
}
