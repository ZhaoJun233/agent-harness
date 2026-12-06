import type { WorkspaceFilePreviewResponse, WriteWorkspaceFileResponse } from "../types/requests";

export const MAX_EDITOR_TABS = 12;

export interface EditorTabFeedback {
  readonly ok: boolean;
  readonly text: string;
}

export interface EditorTab {
  readonly key: string;
  readonly revision: number;
  readonly relPath: string;
  readonly worktreeId: string | null;
  readonly languageHint: string;
  readonly savedContent: string;
  readonly draftContent: string;
  readonly etag: string | null;
  readonly mtimeNs: number | null;
  readonly editable: boolean;
  readonly readonlyReason: string | null;
  readonly redacted: boolean;
  readonly isBinary: boolean;
  readonly truncated: boolean;
  readonly size: number;
  readonly lineCount: number;
  readonly saving: boolean;
  readonly conflictMessage: string | null;
  readonly saveFeedback: EditorTabFeedback | null;
}

export interface UpsertTabResult {
  readonly tabs: readonly EditorTab[];
  readonly activeKey: string | null;
  readonly error: string | null;
}

export function makeEditorTabKey(worktreeId: string | null, relPath: string): string {
  return `${worktreeId ?? "__main__"}::${relPath}`;
}

export function isTabDirty(tab: EditorTab): boolean {
  return tab.editable && tab.draftContent !== tab.savedContent;
}

export function findTabByKey(tabs: readonly EditorTab[], key: string): EditorTab | undefined {
  return tabs.find((item) => item.key === key);
}

export function hasDirtyTab(tabs: readonly EditorTab[], key: string): boolean {
  const existing = findTabByKey(tabs, key);
  return existing !== undefined && isTabDirty(existing);
}

export function canSaveTab(
  target: EditorTab | undefined,
  forceOverwrite: boolean,
): target is EditorTab {
  if (!target?.editable || target.saving) return false;
  return forceOverwrite || isTabDirty(target);
}

function countLines(text: string): number {
  if (!text) return 0;
  return text.split(/\r\n|\n/).length;
}

export function createTabFromPreview(
  preview: WorkspaceFilePreviewResponse,
  revision = 0,
): EditorTab {
  const text = preview.content ?? "";
  return {
    key: makeEditorTabKey(preview.worktree_id, preview.rel_path),
    revision,
    relPath: preview.rel_path,
    worktreeId: preview.worktree_id,
    languageHint: preview.language_hint,
    savedContent: text,
    draftContent: text,
    etag: preview.etag,
    mtimeNs: preview.mtime_ns,
    editable: preview.editable,
    readonlyReason: preview.readonly_reason,
    redacted: preview.redacted,
    isBinary: preview.is_binary,
    truncated: preview.truncated,
    size: preview.size,
    lineCount: preview.line_count,
    saving: false,
    conflictMessage: null,
    saveFeedback: null,
  };
}

export function upsertTabFromPreview(
  tabs: readonly EditorTab[],
  preview: WorkspaceFilePreviewResponse,
  activeKey: string | null = null,
): UpsertTabResult {
  const key = makeEditorTabKey(preview.worktree_id, preview.rel_path);
  const existingIdx = tabs.findIndex((item) => item.key === key);
  if (existingIdx >= 0) {
    const existing = tabs[existingIdx];
    if (existing && isTabDirty(existing)) {
      return { tabs, activeKey: key, error: null };
    }
    const nextRev = existing ? existing.revision + 1 : 0;
    const fresh = createTabFromPreview(preview, nextRev);
    const next = tabs.map((item, idx) => (idx === existingIdx ? fresh : item));
    return { tabs: next, activeKey: key, error: null };
  }
  const fresh = createTabFromPreview(preview, 0);
  if (tabs.length < MAX_EDITOR_TABS) {
    return { tabs: [...tabs, fresh], activeKey: fresh.key, error: null };
  }
  const victim =
    tabs.find((item) => item.key !== activeKey && !isTabDirty(item)) ??
    tabs.find((item) => !isTabDirty(item));
  if (!victim) {
    return {
      tabs,
      activeKey: activeKey ?? tabs[0]?.key ?? null,
      error: `最多同时打开 ${MAX_EDITOR_TABS} 个文件标签，请先保存或关闭未保存标签页。`,
    };
  }
  const next = [...tabs.filter((item) => item.key !== victim.key), fresh];
  return { tabs: next, activeKey: fresh.key, error: null };
}

export function applyTabReloaded(
  tabs: readonly EditorTab[],
  key: string,
  preview: WorkspaceFilePreviewResponse,
): readonly EditorTab[] {
  return tabs.map((tab) =>
    tab.key === key ? createTabFromPreview(preview, tab.revision + 1) : tab,
  );
}

export function updateTabDraft(
  tabs: readonly EditorTab[],
  key: string,
  nextDraft: string,
): readonly EditorTab[] {
  return tabs.map((tab) => {
    if (tab.key !== key || !tab.editable) return tab;
    if (tab.draftContent === nextDraft) return tab;
    return { ...tab, draftContent: nextDraft, saveFeedback: null };
  });
}

export function patchTabStatus(
  tabs: readonly EditorTab[],
  key: string,
  patch: Partial<Pick<EditorTab, "saving" | "conflictMessage" | "saveFeedback">>,
): readonly EditorTab[] {
  return tabs.map((tab) => (tab.key === key ? { ...tab, ...patch } : tab));
}

export function applyTabSaved(
  tabs: readonly EditorTab[],
  key: string,
  res: WriteWorkspaceFileResponse,
  savedSnapshot?: string,
): readonly EditorTab[] {
  return tabs.map((tab) => {
    if (tab.key !== key) return tab;
    const committed = savedSnapshot ?? tab.draftContent;
    const stillDirty = tab.draftContent !== committed;
    return {
      ...tab,
      savedContent: committed,
      etag: res.etag,
      mtimeNs: res.mtime_ns,
      size: res.size,
      lineCount: stillDirty ? countLines(tab.draftContent) : res.line_count,
      saving: false,
      conflictMessage: null,
      saveFeedback: {
        ok: true,
        text: stillDirty ? "已保存快照，仍有未保存更改" : "已保存",
      },
    };
  });
}

export type EditorBatchCloseMode = "others" | "right" | "all";

export function selectBatchCloseKeys(
  tabs: readonly EditorTab[],
  anchorKey: string | null,
  mode: EditorBatchCloseMode,
): readonly string[] {
  if (mode === "all") return tabs.map((tab) => tab.key);
  if (!anchorKey) return [];
  const anchorIdx = tabs.findIndex((tab) => tab.key === anchorKey);
  if (anchorIdx < 0) return [];
  if (mode === "others") return tabs.filter((tab) => tab.key !== anchorKey).map((tab) => tab.key);
  return tabs.slice(anchorIdx + 1).map((tab) => tab.key);
}

export function canStartWorkspaceClose(tabs: readonly EditorTab[], discard: boolean): boolean {
  return !tabs.some((t) => t.saving || (!discard && isTabDirty(t)));
}

export function closeEditorTab(
  tabs: readonly EditorTab[],
  activeKey: string | null,
  targetKey: string,
): { readonly tabs: readonly EditorTab[]; readonly nextActiveKey: string | null } {
  const idx = tabs.findIndex((item) => item.key === targetKey);
  if (idx < 0) return { tabs, nextActiveKey: activeKey };
  const next = tabs.filter((item) => item.key !== targetKey);
  if (activeKey !== targetKey) return { tabs: next, nextActiveKey: activeKey };
  if (next.length === 0) return { tabs: next, nextActiveKey: null };
  return { tabs: next, nextActiveKey: next[Math.min(idx, next.length - 1)]?.key ?? null };
}

export function closeEditorTabsBatch(
  tabs: readonly EditorTab[],
  activeKey: string | null,
  removeKeys: ReadonlySet<string>,
): { readonly tabs: readonly EditorTab[]; readonly nextActiveKey: string | null } {
  if (removeKeys.size === 0) return { tabs, nextActiveKey: activeKey };
  const activeIdx = activeKey ? tabs.findIndex((item) => item.key === activeKey) : -1;
  const next = tabs.filter((item) => !removeKeys.has(item.key));
  if (next.length === 0) return { tabs: next, nextActiveKey: null };
  if (activeKey && !removeKeys.has(activeKey)) return { tabs: next, nextActiveKey: activeKey };
  const candidateIdx = activeIdx >= 0 ? Math.min(activeIdx, next.length - 1) : 0;
  return { tabs: next, nextActiveKey: next[candidateIdx]?.key ?? null };
}
