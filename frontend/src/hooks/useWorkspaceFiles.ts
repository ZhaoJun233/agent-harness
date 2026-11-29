import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ApiError, createApiClient } from "../services/apiClient";
import type { WorkspaceFileEntry, WorkspaceFilePreviewResponse } from "../types/requests";

function formatFileError(err: unknown, fallback: string): string {
  return err instanceof ApiError ? err.message : fallback;
}

export function useWorkspaceFiles(options: {
  readonly repoRoot: string | null;
  readonly active: boolean;
}) {
  const { repoRoot, active } = options;
  const api = useMemo(() => createApiClient(), []);
  const dirSeqMapRef = useRef<Map<string, number>>(new Map());
  const pendingDirsRef = useRef<Set<string>>(new Set());
  const epochRef = useRef(0);
  const fileSeqRef = useRef(0);
  const prevRootRef = useRef<string | null>(repoRoot);
  const prevWtRef = useRef<string | null>(null);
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

  const loadDirectory = useCallback(
    async (relPath: string, wtId: string | null): Promise<void> => {
      const epoch = epochRef.current;
      const nextSeq = (dirSeqMapRef.current.get(relPath) ?? 0) + 1;
      dirSeqMapRef.current.set(relPath, nextSeq);
      pendingDirsRef.current.add(relPath);
      setTreeLoading(true);
      setError(null);
      const isCurrent = () =>
        epoch === epochRef.current && dirSeqMapRef.current.get(relPath) === nextSeq;
      try {
        const res = await api.listWorkspaceFiles(relPath, wtId);
        if (!isCurrent()) return;
        setRootLabel(res.root_label);
        setEntriesByDir((prev) => ({ ...prev, [relPath]: res.entries }));
      } catch (err) {
        if (isCurrent()) setError(formatFileError(err, "加载目录失败"));
      } finally {
        if (isCurrent()) {
          pendingDirsRef.current.delete(relPath);
          setTreeLoading(pendingDirsRef.current.size > 0);
        }
      }
    },
    [api],
  );

  useEffect(() => {
    const rootChanged = prevRootRef.current !== repoRoot;
    const wtChanged = prevWtRef.current !== sourceWorktreeId;
    if (!rootChanged && !wtChanged) return;
    prevRootRef.current = repoRoot;
    if (rootChanged) {
      setRootLabel("");
    }
    if (rootChanged && sourceWorktreeId !== null) {
      prevWtRef.current = null;
      setSourceWorktreeId(null);
    } else {
      prevWtRef.current = sourceWorktreeId;
    }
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
  }, [repoRoot, sourceWorktreeId]);

  useEffect(() => {
    if (!active || !repoRoot || entriesByDir[""] !== undefined) return;
    void loadDirectory("", sourceWorktreeId);
  }, [active, entriesByDir, loadDirectory, repoRoot, sourceWorktreeId]);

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
      const seq = ++fileSeqRef.current;
      setSelectedRelPath(relPath);
      setPreview(null);
      setPreviewLoading(true);
      setError(null);
      try {
        const res = await api.readWorkspaceFile(relPath, sourceWorktreeId);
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
    [api, sourceWorktreeId],
  );

  const refreshRoot = useCallback((): void => {
    epochRef.current += 1;
    dirSeqMapRef.current.clear();
    pendingDirsRef.current.clear();
    setEntriesByDir({});
    setExpandedDirs(new Set());
    if (selectedRelPath) void selectFile(selectedRelPath);
  }, [selectFile, selectedRelPath]);

  return {
    sourceWorktreeId,
    setSourceWorktreeId,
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
