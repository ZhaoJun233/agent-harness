import { useCallback, useRef, useState } from "react";
import { ApiError, type HarnessApiClient } from "../services/apiClient";
import type { DrawerFeedback, DrawerTab } from "../types/diffPath";

export interface UseWorktreeMutationsOptions {
  readonly api: HarnessApiClient;
  readonly workspaceId: string | null;
  readonly activeWorktreeId: string | null;
  readonly targetTaskId: string | null;
  readonly onMutated: () => Promise<void>;
  readonly clearWorktreeView: () => void;
  readonly setActiveTab: (tab: DrawerTab) => void;
}

const formatErr = (reason: unknown, fb: string): string =>
  reason instanceof ApiError ? reason.message : fb;

async function executeGuardedMutation(opts: {
  readonly wtId: string;
  readonly fn: (wtId: string) => Promise<DrawerFeedback>;
  readonly fallbackError: string;
  readonly isCurrent: () => boolean;
  readonly onSuccess?: () => void;
  readonly onMutated: () => Promise<void>;
  readonly setFeedback: (fb: DrawerFeedback | null) => void;
  readonly bumpMutationEpoch: () => void;
}): Promise<void> {
  try {
    const result = await opts.fn(opts.wtId);
    if (!opts.isCurrent()) return;
    opts.onSuccess?.();
    opts.setFeedback(result);
    await opts.onMutated();
  } catch (err) {
    if (opts.isCurrent()) opts.setFeedback({ ok: false, text: formatErr(err, opts.fallbackError) });
  } finally {
    if (opts.isCurrent()) opts.bumpMutationEpoch();
  }
}

export function useWorktreeMutations(options: UseWorktreeMutationsOptions) {
  const {
    api,
    workspaceId,
    activeWorktreeId,
    targetTaskId,
    onMutated,
    clearWorktreeView,
    setActiveTab,
  } = options;
  const mutationSeqRef = useRef(0);
  const busyRef = useRef(false);
  const [actionBusy, setActionBusy] = useState(false);
  const [feedback, setFeedback] = useState<DrawerFeedback | null>(null);

  const resetMutations = useCallback((): void => {
    mutationSeqRef.current += 1;
    busyRef.current = false;
    setFeedback(null);
    setActionBusy(false);
  }, []);

  const bumpMutationEpoch = useCallback((): void => {
    mutationSeqRef.current += 1;
    busyRef.current = false;
    setActionBusy(false);
  }, []);

  const runMutation = useCallback(
    async (
      fn: (wsId: string, wtId: string) => Promise<DrawerFeedback>,
      fallbackError: string,
      onSuccess?: () => void,
    ): Promise<void> => {
      if (!workspaceId || !activeWorktreeId || busyRef.current) return;
      const mutSeq = ++mutationSeqRef.current;
      busyRef.current = true;
      setActionBusy(true);
      setFeedback(null);
      await executeGuardedMutation({
        wtId: activeWorktreeId,
        fn: (wtId) => fn(workspaceId, wtId),
        fallbackError,
        isCurrent: () => mutSeq === mutationSeqRef.current,
        onSuccess,
        onMutated,
        setFeedback,
        bumpMutationEpoch,
      });
    },
    [activeWorktreeId, bumpMutationEpoch, onMutated, workspaceId],
  );

  const mergeWorktree = useCallback(
    () =>
      runMutation(async (wsId, wtId) => {
        const res = await api.mergeWorktree(wsId, wtId);
        return { ok: res.merged, text: res.detail };
      }, "合并失败"),
    [api, runMutation],
  );

  const removeWorktree = useCallback(
    () =>
      runMutation(
        async (wsId, wtId) => {
          await api.removeWorktree(wsId, wtId);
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
