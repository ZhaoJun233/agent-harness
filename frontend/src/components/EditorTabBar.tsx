import { useEffect, useState } from "react";
import { type EditorTab, isTabDirty } from "../hooks/editorTabsState";
import { CloseIcon } from "./Icons";

export interface EditorTabBarProps {
  readonly tabs: readonly EditorTab[];
  readonly activeTabKey: string | null;
  readonly onSelectTab: (key: string) => void;
  readonly onCloseTab: (key: string, force?: boolean) => boolean;
}

function fileBasename(relPath: string): string {
  const parts = relPath.split("/");
  return parts[parts.length - 1] || relPath;
}

export function EditorTabBar({ tabs, activeTabKey, onSelectTab, onCloseTab }: EditorTabBarProps) {
  const [confirmation, setConfirmation] = useState<{
    tab: EditorTab;
    close: EditorTabBarProps["onCloseTab"];
  } | null>(null);
  const pendingTab =
    confirmation?.close === onCloseTab
      ? (tabs.find(
          (item) =>
            item.key === confirmation.tab.key &&
            item.revision === confirmation.tab.revision &&
            isTabDirty(item),
        ) ?? null)
      : null;

  useEffect(() => {
    if (confirmation !== null && !pendingTab) {
      setConfirmation(null);
    }
  }, [confirmation, pendingTab]);

  if (tabs.length === 0) return null;

  const handleCloseClick = (tab: EditorTab): void => {
    if (tab.saving) return;
    const closed = onCloseTab(tab.key, false);
    if (!closed) {
      setConfirmation({ tab, close: onCloseTab });
    } else if (confirmation?.tab.key === tab.key) {
      setConfirmation(null);
    }
  };

  return (
    <div className="border-b border-[var(--border-hairline)] bg-[var(--bg-chrome)]">
      <div
        role="tablist"
        aria-label="已打开文件标签栏"
        className="flex items-center gap-0.5 overflow-x-auto px-2 pt-1"
      >
        {tabs.map((tab) => {
          const active = tab.key === activeTabKey;
          const dirty = isTabDirty(tab);
          const name = fileBasename(tab.relPath);
          return (
            <div
              key={tab.key}
              className={`group flex max-w-44 shrink-0 items-center gap-1 rounded-t-md border-x border-t px-2 py-1 text-2xs transition ${
                active
                  ? "border-[var(--border-subtle)] bg-[var(--bg-canvas)] font-medium text-[var(--text-primary)]"
                  : "border-transparent bg-transparent text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)]"
              }`}
            >
              <button
                type="button"
                role="tab"
                aria-selected={active}
                title={tab.worktreeId ? `[${tab.worktreeId}] ${tab.relPath}` : tab.relPath}
                onClick={() => onSelectTab(tab.key)}
                className="flex min-w-0 items-center gap-1 text-left"
              >
                {tab.worktreeId && (
                  <span className="shrink-0 rounded bg-amber-500/15 px-1 py-px font-mono text-3xs text-[var(--state-warning)]">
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

      {pendingTab && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 border-t border-amber-500/30 bg-amber-500/10 px-3 py-1 text-2xs text-[var(--state-warning)]"
        >
          <span>放弃 {fileBasename(pendingTab.relPath)} 的未保存修改？</span>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              disabled={pendingTab.saving}
              onClick={() => {
                if (pendingTab.saving) return;
                onCloseTab(pendingTab.key, true);
                setConfirmation(null);
              }}
              className="rounded border border-rose-500/40 bg-[var(--cta-danger-bg)] px-2 py-0.5 text-3xs font-medium text-[var(--state-danger)] hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
            >
              确认
            </button>
            <button
              type="button"
              onClick={() => setConfirmation(null)}
              className="rounded border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 py-0.5 text-3xs text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)]"
            >
              取消
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
