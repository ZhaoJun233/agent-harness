import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ApiError, createApiClient, type HarnessApiClient } from "../services/apiClient";
import {
  applyTabReloaded,
  applyTabSaved,
  canSaveTab,
  closeEditorTab,
  type EditorTab,
  findTabByKey,
  hasDirtyTab,
  isTabDirty,
  makeEditorTabKey,
  patchTabStatus,
  updateTabDraft,
  upsertTabFromPreview,
} from "./editorTabsState";

export type CodeEditorApi = Pick<HarnessApiClient, "readWorkspaceFile" | "writeWorkspaceFile">;

export interface UseCodeEditorOptions {
  readonly workspaceId: string | null;
  readonly sourceWorktreeId: string | null;
  readonly api?: CodeEditorApi;
}

interface EditorState {
  readonly tabs: readonly EditorTab[];
  readonly activeTabKey: string | null;
  readonly error: string | null;
}

type CallOutcome<T> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly err: unknown };

const EMPTY_STATE: EditorState = { tabs: [], activeTabKey: null, error: null };

function formatEditorError(err: unknown, fallback: string): string {
  return err instanceof ApiError ? err.message : fallback;
}

function buildSaveErrorPatch(
  err: unknown,
): Pick<EditorTab, "saving" | "conflictMessage" | "saveFeedback"> {
  if (err instanceof ApiError && err.code === "CONFLICT") {
    return { saving: false, conflictMessage: err.message, saveFeedback: null };
  }
  return {
    saving: false,
    conflictMessage: null,
    saveFeedback: { ok: false, text: formatEditorError(err, "保存失败") },
  };
}

async function runEditorCall<T>(fn: () => Promise<T>): Promise<CallOutcome<T>> {
  try {
    return { ok: true, data: await fn() };
  } catch (err) {
    return { ok: false, err };
  }
}

export function useCodeEditor(options: UseCodeEditorOptions) {
  const { workspaceId, sourceWorktreeId, api: injectedApi } = options;
  const defaultApi = useMemo(() => createApiClient(), []);
  const api = injectedApi ?? defaultApi;

  const [state, setState] = useState<EditorState>(EMPTY_STATE);
  const [loadingKey, setLoadingKey] = useState<string | null>(null);

  const stateRef = useRef(state);
  stateRef.current = state;
  const wsEpochRef = useRef(0);
  const openSeqRef = useRef(0);
  const savingKeysRef = useRef<Set<string>>(new Set());
  const tabSeqRef = useRef<Map<string, number>>(new Map());
  const prevWsIdRef = useRef<string | null>(workspaceId);

  const bumpTabSeq = useCallback((key: string): number => {
    const next = (tabSeqRef.current.get(key) ?? 0) + 1;
    tabSeqRef.current.set(key, next);
    return next;
  }, []);

  useEffect(() => {
    if (prevWsIdRef.current === workspaceId) return;
    prevWsIdRef.current = workspaceId;
    wsEpochRef.current += 1;
    openSeqRef.current += 1;
    savingKeysRef.current.clear();
    tabSeqRef.current.clear();
    setState(EMPTY_STATE);
    setLoadingKey(null);
  }, [workspaceId]);

  const openFile = useCallback(
    async (relPath: string, wtId?: string | null): Promise<void> => {
      if (!workspaceId) return;
      const effectiveWt = wtId === undefined ? sourceWorktreeId : wtId;
      const key = makeEditorTabKey(effectiveWt, relPath);
      if (hasDirtyTab(stateRef.current.tabs, key)) {
        openSeqRef.current += 1;
        setLoadingKey(null);
        setState((prev) => ({ ...prev, activeTabKey: key, error: null }));
        return;
      }
      const epoch = wsEpochRef.current;
      const seq = ++openSeqRef.current;
      setLoadingKey(key);
      setState((prev) => (prev.error ? { ...prev, error: null } : prev));
      const outcome = await runEditorCall(() =>
        api.readWorkspaceFile(workspaceId, relPath, effectiveWt),
      );
      if (epoch !== wsEpochRef.current || seq !== openSeqRef.current) return;
      setLoadingKey(null);
      if (!outcome.ok) {
        setState((prev) => ({ ...prev, error: formatEditorError(outcome.err, "读取文件失败") }));
        return;
      }
      setState((prev) => {
        const res = upsertTabFromPreview(prev.tabs, outcome.data, prev.activeTabKey);
        return res.error
          ? { ...prev, error: res.error }
          : { tabs: res.tabs, activeTabKey: res.activeKey, error: null };
      });
    },
    [api, sourceWorktreeId, workspaceId],
  );

  const reloadTab = useCallback(
    async (key: string): Promise<void> => {
      const target = workspaceId ? findTabByKey(stateRef.current.tabs, key) : undefined;
      if (!workspaceId || !target) return;
      const epoch = wsEpochRef.current;
      const seq = bumpTabSeq(key);
      setLoadingKey(key);
      setState((prev) => (prev.error ? { ...prev, error: null } : prev));
      const outcome = await runEditorCall(() =>
        api.readWorkspaceFile(workspaceId, target.relPath, target.worktreeId),
      );
      if (epoch !== wsEpochRef.current) return;
      setLoadingKey((cur) => (cur === key ? null : cur));
      if (tabSeqRef.current.get(key) !== seq) return;
      if (outcome.ok) {
        setState((prev) => ({ ...prev, tabs: applyTabReloaded(prev.tabs, key, outcome.data) }));
        return;
      }
      const text = formatEditorError(outcome.err, "重新加载失败");
      setState((prev) => ({
        ...prev,
        tabs: patchTabStatus(prev.tabs, key, { saveFeedback: { ok: false, text } }),
      }));
    },
    [api, bumpTabSeq, workspaceId],
  );

  const saveTab = useCallback(
    async (key: string, forceOverwrite = false): Promise<boolean> => {
      if (!workspaceId || savingKeysRef.current.has(key)) return false;
      const target = findTabByKey(stateRef.current.tabs, key);
      if (!canSaveTab(target, forceOverwrite)) return false;
      const epoch = wsEpochRef.current;
      const snapshot = target.draftContent;
      savingKeysRef.current.add(key);
      bumpTabSeq(key);
      setState((prev) => ({
        ...prev,
        tabs: patchTabStatus(prev.tabs, key, { saving: true, saveFeedback: null }),
      }));
      const outcome = await runEditorCall(() =>
        api.writeWorkspaceFile(workspaceId, {
          path: target.relPath,
          worktree_id: target.worktreeId,
          content: snapshot,
          expected_etag: target.etag,
          force_overwrite: forceOverwrite,
        }),
      );
      savingKeysRef.current.delete(key);
      if (epoch !== wsEpochRef.current) return false;
      if (outcome.ok) {
        setState((prev) => ({
          ...prev,
          tabs: applyTabSaved(prev.tabs, key, outcome.data, snapshot),
        }));
        return true;
      }
      setState((prev) => ({
        ...prev,
        tabs: patchTabStatus(prev.tabs, key, buildSaveErrorPatch(outcome.err)),
      }));
      return false;
    },
    [api, bumpTabSeq, workspaceId],
  );

  const updateDraft = useCallback(
    (key: string, nextContent: string): void => {
      bumpTabSeq(key);
      setState((prev) => ({ ...prev, tabs: updateTabDraft(prev.tabs, key, nextContent) }));
    },
    [bumpTabSeq],
  );

  const closeTab = useCallback(
    (key: string, force = false): boolean => {
      const target = findTabByKey(stateRef.current.tabs, key);
      if (!target) return true;
      if (isTabDirty(target) && !force) return false;
      bumpTabSeq(key);
      setState((prev) => {
        const { tabs, nextActiveKey } = closeEditorTab(prev.tabs, prev.activeTabKey, key);
        return { tabs, activeTabKey: nextActiveKey, error: null };
      });
      return true;
    },
    [bumpTabSeq],
  );

  const selectTab = useCallback((key: string): void => {
    setState((prev) => ({ ...prev, activeTabKey: key, error: null }));
  }, []);

  const activeTab = useMemo(
    () => (state.activeTabKey ? (findTabByKey(state.tabs, state.activeTabKey) ?? null) : null),
    [state.activeTabKey, state.tabs],
  );

  return {
    tabs: state.tabs,
    activeTab,
    activeTabKey: state.activeTabKey,
    loadingKey,
    error: state.error,
    openFile,
    reloadTab,
    saveTab,
    updateDraft,
    closeTab,
    selectTab,
  };
}

export type CodeEditorHandle = ReturnType<typeof useCodeEditor>;
