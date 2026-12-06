import { closeEditorTabsBatch, type EditorTab, isTabDirty } from "./editorTabsState";
import {
  type EditorOpTracker,
  type EditorWorkspaceState,
  makeScopedTabKey,
} from "./editorWorkspaceStore";

export function partitionBatchCloseTabs(opts: {
  readonly workspaceId: string;
  readonly tabs: readonly EditorTab[];
  readonly keys: readonly string[];
  readonly force: boolean;
  readonly savingKeys: ReadonlySet<string>;
}) {
  const requested = new Set(opts.keys);
  const closableKeys: string[] = [];
  const blockedDirtyKeys: string[] = [];
  for (const tab of opts.tabs) {
    if (!requested.has(tab.key)) continue;
    if (tab.saving || opts.savingKeys.has(makeScopedTabKey(opts.workspaceId, tab.key))) continue;
    if (isTabDirty(tab) && !opts.force) blockedDirtyKeys.push(tab.key);
    else closableKeys.push(tab.key);
  }
  return { closableKeys, blockedDirtyKeys };
}

export function applyCloseTabsBatch(opts: {
  readonly workspaceId: string;
  readonly tabs: readonly EditorTab[];
  readonly activeTabKey: string | null;
  readonly keys: readonly string[];
  readonly force: boolean;
  readonly tracker: EditorOpTracker;
  readonly error: string | null;
}): { readonly state: EditorWorkspaceState; readonly blockedDirtyKeys: readonly string[] } {
  const { closableKeys, blockedDirtyKeys } = partitionBatchCloseTabs({
    ...opts,
    savingKeys: opts.tracker.savingKeys,
  });
  if (closableKeys.length === 0) {
    return {
      state: { tabs: opts.tabs, activeTabKey: opts.activeTabKey, error: opts.error },
      blockedDirtyKeys,
    };
  }
  for (const key of closableKeys) {
    const scoped = makeScopedTabKey(opts.workspaceId, key);
    opts.tracker.bumpTab(scoped);
    opts.tracker.bumpReload(scoped);
  }
  const { tabs, nextActiveKey } = closeEditorTabsBatch(
    opts.tabs,
    opts.activeTabKey,
    new Set(closableKeys),
  );
  return { state: { tabs, activeTabKey: nextActiveKey, error: null }, blockedDirtyKeys };
}

export function tryCloseSingleEditorTab(opts: {
  readonly workspaceId: string;
  readonly tabs: readonly EditorTab[];
  readonly activeTabKey: string | null;
  readonly key: string;
  readonly force: boolean;
  readonly tracker: EditorOpTracker;
}) {
  const target = opts.tabs.find((item) => item.key === opts.key);
  if (!target) return { closed: true, tabs: opts.tabs, nextActiveKey: opts.activeTabKey };
  const scoped = makeScopedTabKey(opts.workspaceId, opts.key);
  if (target.saving || opts.tracker.savingKeys.has(scoped)) {
    return { closed: false, tabs: opts.tabs, nextActiveKey: opts.activeTabKey };
  }
  const { state, blockedDirtyKeys } = applyCloseTabsBatch({
    ...opts,
    keys: [opts.key],
    error: null,
  });
  return {
    closed: blockedDirtyKeys.length === 0,
    tabs: state.tabs,
    nextActiveKey: state.activeTabKey,
  };
}
