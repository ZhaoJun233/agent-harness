import { useCallback, useEffect, useRef, useState } from "react";
import {
  type EditorBatchCloseMode,
  type EditorTab,
  isTabDirty,
  selectBatchCloseKeys,
} from "../hooks/editorTabsState";
import { EditorBatchMenu, EditorDirtyConfirmBar } from "./EditorTabMenus";
import { CloseIcon, MoreIcon } from "./Icons";

export interface EditorTabBarProps {
  readonly tabs: readonly EditorTab[];
  readonly activeTabKey: string | null;
  readonly closeActiveSignal?: number;
  readonly onSelectTab: (key: string) => void;
  readonly onCloseTab: (key: string, force?: boolean) => boolean;
  readonly onCloseTabs?: (keys: readonly string[], force?: boolean) => readonly string[];
}

interface ConfirmSnapshot {
  readonly key: string;
  readonly revision: number;
}

const fileBasename = (relPath: string): string => relPath.split("/").pop() || relPath;

function pruneConfirmation(snapshots: readonly ConfirmSnapshot[], closedKeys: readonly string[]) {
  const remaining = snapshots.filter((s) => !closedKeys.includes(s.key));
  return remaining.length > 0 ? { snapshots: remaining } : null;
}

function collectPendingTabs(
  tabs: readonly EditorTab[],
  confirmation: { readonly snapshots: readonly ConfirmSnapshot[] } | null,
): readonly EditorTab[] {
  if (!confirmation) return [];
  return tabs.filter((item) =>
    confirmation.snapshots.some(
      (snap) => snap.key === item.key && snap.revision === item.revision && isTabDirty(item),
    ),
  );
}

export function EditorTabBar({
  tabs,
  activeTabKey,
  closeActiveSignal = 0,
  onSelectTab,
  onCloseTab,
  onCloseTabs,
}: EditorTabBarProps) {
  const [confirmation, setConfirmation] = useState<{
    readonly snapshots: readonly ConfirmSnapshot[];
  } | null>(null);
  const [menuState, setMenuState] = useState<{
    readonly anchorKey: string | null;
    readonly fromContext: boolean;
  } | null>(null);
  const prevSignalRef = useRef(closeActiveSignal);
  const closeActiveRef = useRef<() => void>(() => {});

  const pendingTabs = collectPendingTabs(tabs, confirmation);

  useEffect(() => {
    if (confirmation !== null && pendingTabs.length === 0) setConfirmation(null);
  }, [confirmation, pendingTabs.length]);

  useEffect(() => {
    if (closeActiveSignal > prevSignalRef.current) {
      prevSignalRef.current = closeActiveSignal;
      closeActiveRef.current();
    } else {
      prevSignalRef.current = closeActiveSignal;
    }
  }, [closeActiveSignal]);

  const dismissMenu = useCallback(() => setMenuState(null), []);

  const runCloseKeys = (keys: readonly string[], force = false): void => {
    if (keys.length === 0) return;
    const blocked = onCloseTabs
      ? onCloseTabs(keys, force)
      : keys.filter((key) => !onCloseTab(key, force));
    if (force || blocked.length === 0) {
      if (confirmation) setConfirmation(pruneConfirmation(confirmation.snapshots, keys));
      return;
    }
    const snapshots = tabs
      .filter((t) => blocked.includes(t.key) && isTabDirty(t) && !t.saving)
      .map((t) => ({ key: t.key, revision: t.revision }));
    setConfirmation(snapshots.length > 0 ? { snapshots } : null);
  };

  const handleCloseClick = (tab: EditorTab): void => {
    if (!tab.saving) runCloseKeys([tab.key], false);
  };

  closeActiveRef.current = () => {
    const active = tabs.find((t) => t.key === activeTabKey);
    if (active) handleCloseClick(active);
  };

  if (tabs.length === 0) return null;

  const handleBatchMode = (mode: EditorBatchCloseMode): void => {
    const anchor = menuState?.anchorKey ?? activeTabKey ?? tabs[0]?.key ?? null;
    setMenuState(null);
    runCloseKeys(selectBatchCloseKeys(tabs, anchor, mode), false);
  };

  const anchorForMenu = menuState?.anchorKey ?? activeTabKey ?? tabs[0]?.key ?? null;

  return (
    <div className="border-b border-[var(--border-hairline)] bg-[var(--bg-chrome)]">
      <div className="flex items-center justify-between gap-1 px-2 pt-1">
        <div
          role="tablist"
          aria-label="已打开文件标签栏"
          className="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto"
        >
          {tabs.map((tab) => {
            const active = tab.key === activeTabKey;
            const dirty = isTabDirty(tab);
            const name = fileBasename(tab.relPath);
            return (
              <div
                key={tab.key}
                data-editor-tab={tab.key}
                className={`ui-transition group flex max-w-44 shrink-0 items-center gap-1 rounded-t-md border-b-2 px-2 py-1 text-2xs ${
                  active
                    ? "border-b-[var(--state-running)] bg-[var(--bg-canvas)] font-medium text-[var(--text-primary)]"
                    : "border-b-transparent bg-transparent text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)]/60"
                }`}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={active}
                  title={tab.worktreeId ? `[${tab.worktreeId}] ${tab.relPath}` : tab.relPath}
                  onClick={() => onSelectTab(tab.key)}
                  onMouseDown={(e) => {
                    if (e.button === 1) e.preventDefault();
                  }}
                  onAuxClick={(e) => {
                    if (e.button === 1) {
                      e.preventDefault();
                      handleCloseClick(tab);
                    }
                  }}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    setMenuState({ anchorKey: tab.key, fromContext: true });
                  }}
                  className="flex min-w-0 items-center gap-1 text-left"
                >
                  {tab.worktreeId && (
                    <span className="shrink-0 rounded bg-amber-500/15 px-1 py-px font-mono text-2xs text-[var(--state-warning)]">
                      wt
                    </span>
                  )}
                  <span className="truncate font-mono">{name}</span>
                  {dirty && (
                    <span title="未保存修改" className="shrink-0 text-[var(--state-warning)]">
                      ●
                    </span>
                  )}
                </button>
                <button
                  type="button"
                  aria-label={`关闭 ${name}`}
                  title={tab.saving ? "保存中，暂不可关闭" : "关闭标签"}
                  disabled={tab.saving}
                  onClick={() => handleCloseClick(tab)}
                  className="shrink-0 rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <CloseIcon className="h-2.5 w-2.5" />
                </button>
              </div>
            );
          })}
        </div>

        <div className="relative shrink-0 pb-1">
          <button
            type="button"
            aria-label="标签页批量关闭"
            aria-expanded={menuState !== null}
            title="批量关闭标签页"
            onClick={() =>
              setMenuState((prev) =>
                prev ? null : { anchorKey: anchorForMenu, fromContext: false },
              )
            }
            className="rounded p-1 text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
          >
            <MoreIcon className="h-3.5 w-3.5" />
          </button>
          {menuState && (
            <EditorBatchMenu
              hasAnchor={anchorForMenu !== null}
              includeSelf={menuState.fromContext}
              onSelectMode={handleBatchMode}
              onCloseSelf={() => {
                const target = tabs.find((t) => t.key === menuState.anchorKey);
                setMenuState(null);
                if (target) handleCloseClick(target);
              }}
              onDismiss={dismissMenu}
            />
          )}
        </div>
      </div>

      <EditorDirtyConfirmBar
        pendingTabs={pendingTabs}
        onConfirm={() => {
          const forceKeys = pendingTabs.filter((t) => !t.saving).map((t) => t.key);
          if (forceKeys.length > 0) runCloseKeys(forceKeys, true);
          setConfirmation(null);
        }}
        onCancel={() => setConfirmation(null)}
      />
    </div>
  );
}
