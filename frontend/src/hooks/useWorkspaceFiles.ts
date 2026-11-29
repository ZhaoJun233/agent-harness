import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ApiError, createApiClient } from "../services/apiClient";
import type { WorkspaceFileEntry, WorkspaceFilePreviewResponse } from "../types/requests";

function formatFileError(err: unknown, fallback: string): string {
  return err instanceof ApiError ? err.message : fallback;
}

export function useWorkspaceFiles(options: {
  readonly workspaceId: string | null;
  readonly repoRoot: string | null;
  readonly active: boolean;
}) {
  const { workspaceId, repoRoot, active } = options;
  const api = useMemo(() => createApiClient(), []);
  const dirSeqMapRef = useRef<Map<string, number>>(new Map());
  const pendingDirsRef = useRef<Set<string>>(new Set());
  const epochRef = useRef(0);
  const fileSeqRef = useRef(0);
  const prevWsRef = useRef<string | null>(workspaceId);
  const prevRootRef = useRef<string | null>(repoRoot);
  const prevWtRef = useRef<string | null>(null);
  const pendingSourceRef = useRef<{ readonly wsId: string; readonly wtId: string | null } | null>(
    null,
  );
  const [sourceWorktreeId, setSourceWorktreeId] = useState<string | null>(null);
  const [rootLabel, setRootLabel] = useState<string>("");
  const [entriesByDir, setEntriesByDir] = useState<
    Readonly<Record<string, readonly WorkspaceFileEntry[]>>
  >({});
  const [expandedDirs, setExpandedDirs] = useState<ReadonlySet<string>>(() => new Set());
  const [selectedRelPath, setSelectedRelPath] = useState<string | null>(null);
  const [preview, setPreview] = useState<WorkspaceFilePreviewResponse | null>(null);
  const [treeLoading, setTreeLoading] = useState(false);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const finishDirLoad = useCallback((relPath: string): void => {
    pendingDirsRef.current.delete(relPath);
    setTreeLoading(pendingDirsRef.current.size > 0);
  }, []);

  const startDirLoad = useCallback((relPath: string): (() => boolean) => {
    const epoch = epochRef.current;
    const nextSeq = (dirSeqMapRef.current.get(relPath) ?? 0) + 1;
    dirSeqMapRef.current.set(relPath, nextSeq);
    pendingDirsRef.current.add(relPath);
    setTreeLoading(true);
    setError(null);
    return () => epoch === epochRef.current && dirSeqMapRef.current.get(relPath) === nextSeq;
  }, []);

  const loadDirectory = useCallback(
    async (relPath: string, wtId: string | null): Promise<void> => {
      if (!workspaceId) return;
      const isCurrent = startDirLoad(relPath);
      try {
        const res = await api.listWorkspaceFiles(workspaceId, relPath, wtId);
        if (!isCurrent()) return;
        setRootLabel(res.root_label);
        setEntriesByDir((prev) => ({ ...prev, [relPath]: res.entries }));
      } catch (err) {
        if (isCurrent()) setError(formatFileError(err, "加载目录失败"));
      } finally {
        if (isCurrent()) finishDirLoad(relPath);
      }
    },
    [api, finishDirLoad, startDirLoad, workspaceId],
  );

  const resetTreeState = useCallback((): void => {
    epochRef.current += 1;
    dirSeqMapRef.current.clear();
    pendingDirsRef.current.clear();
    fileSeqRef.current += 1;
    setTreeLoading(false);
    setPreviewLoading(false);
    setEntriesByDir({});
    setExpandedDirs(new Set());
    setSelectedRelPath(null);
    setPreview(null);
    setError(null);
  }, []);

  const resolveNextWorktreeOnSwitch = useCallback(
    (nextWsId: string | null): void => {
      setRootLabel("");
      const pending = pendingSourceRef.current;
      const nextWt = pending?.wsId === nextWsId ? pending.wtId : null;
      pendingSourceRef.current = null;
      prevWtRef.current = nextWt;
      if (sourceWorktreeId !== nextWt) setSourceWorktreeId(nextWt);
    },
    [sourceWorktreeId],
  );

  useEffect(() => {
    const wsChanged = prevWsRef.current !== workspaceId || prevRootRef.current !== repoRoot;
    const wtChanged = prevWtRef.current !== sourceWorktreeId;
    if (!wsChanged && !wtChanged) return;
    prevWsRef.current = workspaceId;
    prevRootRef.current = repoRoot;
    if (wsChanged) resolveNextWorktreeOnSwitch(workspaceId);
    else prevWtRef.current = sourceWorktreeId;
    resetTreeState();
  }, [repoRoot, resetTreeState, resolveNextWorktreeOnSwitch, sourceWorktreeId, workspaceId]);

  useEffect(() => {
    if (!active || !workspaceId || !repoRoot || entriesByDir[""] !== undefined) return;
    void loadDirectory("", sourceWorktreeId);
  }, [active, entriesByDir, loadDirectory, repoRoot, sourceWorktreeId, workspaceId]);

  const toggleDir = useCallback(
    (relPath: string): void => {
      const willExpand = !expandedDirs.has(relPath);
      setExpandedDirs((prev) => {
        const next = new Set(prev);
        if (next.has(relPath)) next.delete(relPath);
        else next.add(relPath);
        return next;
      });
      if (willExpand && entriesByDir[relPath] === undefined) {
        void loadDirectory(relPath, sourceWorktreeId);
      }
    },
    [entriesByDir, expandedDirs, loadDirectory, sourceWorktreeId],
  );

  const selectFile = useCallback(
    async (relPath: string): Promise<void> => {
      if (!workspaceId) return;
      const seq = ++fileSeqRef.current;
      setSelectedRelPath(relPath);
      setPreview(null);
      setPreviewLoading(true);
      setError(null);
      try {
        const res = await api.readWorkspaceFile(workspaceId, relPath, sourceWorktreeId);
        if (seq === fileSeqRef.current) setPreview(res);
      } catch (err) {
        if (seq === fileSeqRef.current) {
          setPreview(null);
          setError(formatFileError(err, "读取文件失败"));
        }
      } finally {
        if (seq === fileSeqRef.current) setPreviewLoading(false);
      }
    },
    [api, sourceWorktreeId, workspaceId],
  );

  const refreshRoot = useCallback((): void => {
    epochRef.current += 1;
    dirSeqMapRef.current.clear();
    pendingDirsRef.current.clear();
    setEntriesByDir({});
    setExpandedDirs(new Set());
    if (selectedRelPath) void selectFile(selectedRelPath);
  }, [selectFile, selectedRelPath]);

  const setPendingSourceWorktree = useCallback((wsId: string, wtId: string | null): void => {
    pendingSourceRef.current = { wsId, wtId };
  }, []);

  return {
    sourceWorktreeId,
    setSourceWorktreeId,
    setPendingSourceWorktree,
    rootLabel,
    entriesByDir,
    expandedDirs,
    selectedRelPath,
    preview,
    treeLoading,
    previewLoading,
    error,
    toggleDir,
    selectFile,
    refreshRoot,
  };
}

export type WorkspaceFilesHandle = ReturnType<typeof useWorkspaceFiles>;
