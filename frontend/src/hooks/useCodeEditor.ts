import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createApiClient, type HarnessApiClient } from "../services/apiClient";
import { applyCloseTabsBatch, tryCloseSingleEditorTab } from "./editorTabClose";
import {
  canSaveTab,
  canStartWorkspaceClose,
  findTabByKey,
  hasDirtyTab,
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
      const wt = wtId === undefined ? sourceWorktreeId : wtId;
      const key = makeEditorTabKey(wt, relPath);
      if (hasDirtyTab(getWorkspaceEditorState(bucketsRef.current, wsId).tabs, key)) {
        openSeqRef.current += 1;
        setLoadingKey(null);
        return mutateWorkspace(wsId, (p) => ({ ...p, activeTabKey: key, error: null }));
      }
      const seq = ++openSeqRef.current;
      setLoadingKey(key);
      mutateWorkspace(wsId, (p) => (p.error ? { ...p, error: null } : p));
      const outcome = await runEditorCall(() => api.readWorkspaceFile(wsId, relPath, wt));
      if (activeWsIdRef.current !== wsId || seq !== openSeqRef.current) return;
      setLoadingKey(null);
      mutateWorkspace(wsId, (p) => applyOpenFileOutcome(p, outcome));
    },
    [api, mutateWorkspace, sourceWorktreeId, workspaceId],
  );

  const reloadTab = useCallback(
    async (key: string): Promise<void> => {
      if (!workspaceId) return;
      const wsId = workspaceId;
      const scoped = makeScopedTabKey(wsId, key);
      const target = findTabByKey(getWorkspaceEditorState(bucketsRef.current, wsId).tabs, key);
      if (!target || target.saving || tracker.savingKeys.has(scoped)) return;
      tracker.bumpTab(scoped);
      const rSeq = tracker.bumpReload(scoped);
      setLoadingKey(key);
      mutateWorkspace(wsId, (p) => (p.error ? { ...p, error: null } : p));
      const outcome = await runEditorCall(() =>
        api.readWorkspaceFile(wsId, target.relPath, target.worktreeId),
      );
      if (activeWsIdRef.current === wsId) setLoadingKey((cur) => (cur === key ? null : cur));
      const stale = tracker.reloadSeqs.get(scoped) !== rSeq;
      if (stale || !findTabByKey(getWorkspaceEditorState(bucketsRef.current, wsId).tabs, key))
        return;
      mutateWorkspace(wsId, (p) => applyReloadTabOutcome(p, key, outcome));
    },
    [api, mutateWorkspace, tracker, workspaceId],
  );

  const saveTab = useCallback(
    async (key: string, forceOverwrite = false, wsId = workspaceId): Promise<boolean> => {
      if (!wsId || closing.current.has(wsId)) return false;
      const scoped = makeScopedTabKey(wsId, key);
      const target = findTabByKey(getWorkspaceEditorState(bucketsRef.current, wsId).tabs, key);
      if (tracker.savingKeys.has(scoped) || !canSaveTab(target, forceOverwrite)) return false;
      const snapshot = target.draftContent;
      tracker.savingKeys.add(scoped);
      const seq = tracker.bumpTab(scoped);
      tracker.bumpReload(scoped);
      mutateWorkspace(wsId, (p) => ({
        ...p,
        tabs: patchTabStatus(p.tabs, key, { saving: true, saveFeedback: null }),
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
      tracker.savingKeys.delete(scoped);
      const stale = tracker.tabSeqs.get(scoped) !== seq;
      if (stale || !findTabByKey(getWorkspaceEditorState(bucketsRef.current, wsId).tabs, key))
        return false;
      mutateWorkspace(wsId, (p) => applySaveTabOutcome(p, key, snapshot, outcome));
      return outcome.ok;
    },
    [api, mutateWorkspace, tracker, workspaceId],
  );

  const updateDraft = useCallback(
    (key: string, nextContent: string): void => {
      if (!workspaceId) return;
      tracker.bumpReload(makeScopedTabKey(workspaceId, key));
      mutateWorkspace(workspaceId, (p) => ({
        ...p,
        tabs: updateTabDraft(p.tabs, key, nextContent),
      }));
    },
    [mutateWorkspace, tracker, workspaceId],
  );

  const closeTab = useCallback(
    (key: string, force = false): boolean => {
      if (!workspaceId) return true;
      let closed = true;
      mutateWorkspace(workspaceId, (prev) => {
        const res = tryCloseSingleEditorTab({ ...prev, workspaceId, key, force, tracker });
        closed = res.closed;
        return res.closed ? { tabs: res.tabs, activeTabKey: res.nextActiveKey, error: null } : prev;
      });
      return closed;
    },
    [mutateWorkspace, tracker, workspaceId],
  );

  const closeTabs = useCallback(
    (keys: readonly string[], force = false): readonly string[] => {
      if (!workspaceId || keys.length === 0) return [];
      let blocked: readonly string[] = [];
      mutateWorkspace(workspaceId, (prev) => {
        const res = applyCloseTabsBatch({ ...prev, workspaceId, keys, force, tracker });
        blocked = res.blockedDirtyKeys;
        return res.state;
      });
      return blocked;
    },
    [mutateWorkspace, tracker, workspaceId],
  );

  const selectTab = useCallback(
    (key: string) => {
      if (workspaceId)
        mutateWorkspace(workspaceId, (p) => ({ ...p, activeTabKey: key, error: null }));
    },
    [mutateWorkspace, workspaceId],
  );

  const state = getWorkspaceEditorState(buckets, workspaceId);
  const activeTab = useMemo(
    () => (state.activeTabKey ? (findTabByKey(state.tabs, state.activeTabKey) ?? null) : null),
    [state.activeTabKey, state.tabs],
  );

  const guardClose = async (wsId: string, discard: boolean, close: () => Promise<unknown>) => {
    const tabs = getWorkspaceEditorState(bucketsRef.current, wsId).tabs;
    if (closing.current.has(wsId) || !canStartWorkspaceClose(tabs, discard)) return;
    closing.current.add(wsId);
    setClosingIds(new Set(closing.current));
    try {
      await close();
    } finally {
      closing.current.delete(wsId);
      setClosingIds(new Set(closing.current));
    }
  };

  return {
    workspaceId,
    closing: workspaceId !== null && closingIds.has(workspaceId),
    tabsFor: (wsId: string) => getWorkspaceEditorState(bucketsRef.current, wsId).tabs,
    guardClose,
    tabs: state.tabs,
    activeTab,
    activeTabKey: state.activeTabKey,
    loadingKey,
    error: state.error,
    totalDirtyCount: useMemo(() => countTotalDirtyTabs(buckets), [buckets]),
    openFile,
    reloadTab,
    saveTab,
    updateDraft,
    closeTab,
    closeTabs,
    selectTab,
  };
}

export type CodeEditorHandle = ReturnType<typeof useCodeEditor>;
