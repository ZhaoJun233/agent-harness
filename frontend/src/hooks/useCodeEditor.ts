import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createApiClient, type HarnessApiClient } from "../services/apiClient";
import {
  canSaveTab,
  closeEditorTab,
  findTabByKey,
  hasDirtyTab,
  isTabDirty,
  makeEditorTabKey,
  patchTabStatus,
  updateTabDraft,
} from "./editorTabsState";
import {
  applyOpenFileOutcome,
  applyReloadTabOutcome,
  applySaveTabOutcome,
  countTotalDirtyTabs,
  createEditorOpTracker,
  type EditorBuckets,
  type EditorOpTracker,
  type EditorWorkspaceState,
  getWorkspaceEditorState,
  makeScopedTabKey,
  pruneClosedWorkspaceBuckets,
  runEditorCall,
  updateWorkspaceEditorBucket,
} from "./editorWorkspaceStore";

export type CodeEditorApi = Pick<HarnessApiClient, "readWorkspaceFile" | "writeWorkspaceFile">;

export interface UseCodeEditorOptions {
  readonly workspaceId: string | null;
  readonly sourceWorktreeId: string | null;
  readonly openWorkspaceIds?: readonly string[];
  readonly api?: CodeEditorApi;
}

export function useCodeEditor(options: UseCodeEditorOptions) {
  const { workspaceId, sourceWorktreeId, openWorkspaceIds, api: injectedApi } = options;
  const defaultApi = useMemo(() => createApiClient(), []);
  const api = injectedApi ?? defaultApi;
  const [buckets, setBuckets] = useState<EditorBuckets>({});
  const [loadingKey, setLoadingKey] = useState<string | null>(null);

  const bucketsRef = useRef<EditorBuckets>(buckets);
  const closing = useRef(new Set<string>());
  const [closingIds, setClosingIds] = useState<ReadonlySet<string>>(new Set());
  const activeWsIdRef = useRef<string | null>(workspaceId);
  activeWsIdRef.current = workspaceId;
  const openSeqRef = useRef(0);
  const trackerRef = useRef<EditorOpTracker | null>(null);
  if (trackerRef.current === null) trackerRef.current = createEditorOpTracker();
  const tracker = trackerRef.current;
  const prevWsIdRef = useRef<string | null>(workspaceId);

  const mutateWorkspace = useCallback(
    (wsId: string, updater: (prev: EditorWorkspaceState) => EditorWorkspaceState): void => {
      const next = updateWorkspaceEditorBucket(bucketsRef.current, wsId, updater);
      bucketsRef.current = next;
      setBuckets(next);
    },
    [],
  );

  useEffect(() => {
    if (prevWsIdRef.current === workspaceId) return;
    prevWsIdRef.current = workspaceId;
    openSeqRef.current += 1;
    setLoadingKey(null);
  }, [workspaceId]);

  useEffect(() => {
    if (openWorkspaceIds === undefined) return;
    const pruned = pruneClosedWorkspaceBuckets(bucketsRef.current, openWorkspaceIds, workspaceId);
    if (pruned.removedIds.length === 0) return;
    for (const removedWsId of pruned.removedIds) tracker.pruneWorkspace(removedWsId);
    bucketsRef.current = pruned.buckets;
    setBuckets(pruned.buckets);
  }, [openWorkspaceIds, tracker, workspaceId]);

  const openFile = useCallback(
    async (relPath: string, wtId?: string | null): Promise<void> => {
      if (!workspaceId) return;
      const wsId = workspaceId;
      const effectiveWt = wtId === undefined ? sourceWorktreeId : wtId;
      const key = makeEditorTabKey(effectiveWt, relPath);
      if (hasDirtyTab(getWorkspaceEditorState(bucketsRef.current, wsId).tabs, key)) {
        openSeqRef.current += 1;
        setLoadingKey(null);
        mutateWorkspace(wsId, (prev) => ({ ...prev, activeTabKey: key, error: null }));
        return;
      }
      const seq = ++openSeqRef.current;
      setLoadingKey(key);
      mutateWorkspace(wsId, (prev) => (prev.error ? { ...prev, error: null } : prev));
      const outcome = await runEditorCall(() => api.readWorkspaceFile(wsId, relPath, effectiveWt));
      if (activeWsIdRef.current !== wsId || seq !== openSeqRef.current) return;
      setLoadingKey(null);
      mutateWorkspace(wsId, (prev) => applyOpenFileOutcome(prev, outcome));
    },
    [api, mutateWorkspace, sourceWorktreeId, workspaceId],
  );

  const reloadTab = useCallback(
    async (key: string): Promise<void> => {
      if (!workspaceId) return;
      const wsId = workspaceId;
      const scopedKey = makeScopedTabKey(wsId, key);
      const target = findTabByKey(getWorkspaceEditorState(bucketsRef.current, wsId).tabs, key);
      if (!target || target.saving || tracker.savingKeys.has(scopedKey)) return;
      tracker.bumpTab(scopedKey);
      const reloadSeq = tracker.bumpReload(scopedKey);
      setLoadingKey(key);
      mutateWorkspace(wsId, (prev) => (prev.error ? { ...prev, error: null } : prev));
      const outcome = await runEditorCall(() =>
        api.readWorkspaceFile(wsId, target.relPath, target.worktreeId),
      );
      if (activeWsIdRef.current === wsId) setLoadingKey((cur) => (cur === key ? null : cur));
      if (
        tracker.reloadSeqs.get(scopedKey) !== reloadSeq ||
        !findTabByKey(getWorkspaceEditorState(bucketsRef.current, wsId).tabs, key)
      ) {
        return;
      }
      mutateWorkspace(wsId, (prev) => applyReloadTabOutcome(prev, key, outcome));
    },
    [api, mutateWorkspace, tracker, workspaceId],
  );

  const saveTab = useCallback(
    async (key: string, forceOverwrite = false, wsId = workspaceId): Promise<boolean> => {
      if (!wsId || closing.current.has(wsId)) return false;
      const scopedKey = makeScopedTabKey(wsId, key);
      if (tracker.savingKeys.has(scopedKey)) return false;
      const target = findTabByKey(getWorkspaceEditorState(bucketsRef.current, wsId).tabs, key);
      if (!canSaveTab(target, forceOverwrite)) return false;
      const snapshot = target.draftContent;
      tracker.savingKeys.add(scopedKey);
      const seq = tracker.bumpTab(scopedKey);
      tracker.bumpReload(scopedKey);
      mutateWorkspace(wsId, (prev) => ({
        ...prev,
        tabs: patchTabStatus(prev.tabs, key, { saving: true, saveFeedback: null }),
      }));
      const outcome = await runEditorCall(() =>
        api.writeWorkspaceFile(wsId, {
          path: target.relPath,
          worktree_id: target.worktreeId,
          content: snapshot,
          expected_etag: target.etag,
          force_overwrite: forceOverwrite,
        }),
      );
      tracker.savingKeys.delete(scopedKey);
      if (
        tracker.tabSeqs.get(scopedKey) !== seq ||
        !findTabByKey(getWorkspaceEditorState(bucketsRef.current, wsId).tabs, key)
      ) {
        return false;
      }
      mutateWorkspace(wsId, (prev) => applySaveTabOutcome(prev, key, snapshot, outcome));
      return outcome.ok;
    },
    [api, mutateWorkspace, tracker, workspaceId],
  );

  const updateDraft = useCallback(
    (key: string, nextContent: string): void => {
      if (!workspaceId) return;
      tracker.bumpReload(makeScopedTabKey(workspaceId, key));
      mutateWorkspace(workspaceId, (prev) => ({
        ...prev,
        tabs: updateTabDraft(prev.tabs, key, nextContent),
      }));
    },
    [mutateWorkspace, tracker, workspaceId],
  );

  const closeTab = useCallback(
    (key: string, force = false): boolean => {
      if (!workspaceId) return true;
      const scopedKey = makeScopedTabKey(workspaceId, key);
      const target = findTabByKey(
        getWorkspaceEditorState(bucketsRef.current, workspaceId).tabs,
        key,
      );
      if (!target) return true;
      if (target.saving || tracker.savingKeys.has(scopedKey)) return false;
      if (isTabDirty(target) && !force) return false;
      tracker.bumpTab(scopedKey);
      tracker.bumpReload(scopedKey);
      mutateWorkspace(workspaceId, (prev) => {
        const { tabs, nextActiveKey } = closeEditorTab(prev.tabs, prev.activeTabKey, key);
        return { tabs, activeTabKey: nextActiveKey, error: null };
      });
      return true;
    },
    [mutateWorkspace, tracker, workspaceId],
  );

  const selectTab = useCallback(
    (key: string): void => {
      if (!workspaceId) return;
      mutateWorkspace(workspaceId, (prev) => ({ ...prev, activeTabKey: key, error: null }));
    },
    [mutateWorkspace, workspaceId],
  );

  const state = getWorkspaceEditorState(buckets, workspaceId);
  const activeTab = useMemo(
    () => (state.activeTabKey ? (findTabByKey(state.tabs, state.activeTabKey) ?? null) : null),
    [state.activeTabKey, state.tabs],
  );
  const totalDirtyCount = useMemo(() => countTotalDirtyTabs(buckets), [buckets]);

  return {
    workspaceId,
    closing: workspaceId !== null && closingIds.has(workspaceId),
    tabsFor: (wsId: string) => getWorkspaceEditorState(bucketsRef.current, wsId).tabs,
    guardClose: async (wsId: string, discard: boolean, close: () => Promise<unknown>) => {
      const tabs = getWorkspaceEditorState(bucketsRef.current, wsId).tabs;
      if (closing.current.has(wsId) || tabs.some((t) => t.saving || (!discard && isTabDirty(t))))
        return;
      closing.current.add(wsId);
      setClosingIds(new Set(closing.current));
      try {
        await close();
      } finally {
        closing.current.delete(wsId);
        setClosingIds(new Set(closing.current));
      }
    },
    tabs: state.tabs,
    activeTab,
    activeTabKey: state.activeTabKey,
    loadingKey,
    error: state.error,
    totalDirtyCount,
    openFile,
    reloadTab,
    saveTab,
    updateDraft,
    closeTab,
    selectTab,
  };
}

export type CodeEditorHandle = ReturnType<typeof useCodeEditor>;
