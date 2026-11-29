import { useEffect, useRef, useState } from "react";
import type { WorkspaceInfo } from "../types/protocol";
import { ChevronIcon, FolderIcon } from "./Icons";

export interface WorkspaceSwitcherProps {
  readonly workspace: WorkspaceInfo | null;
  readonly disabled: boolean;
  readonly onSwitchWorkspace: (repoRoot: string) => void;
  readonly onOpenPicker: () => void;
}

export function repoDisplayName(repoRoot: string): string {
  const parts = repoRoot.replace(/[\\/]+$/, "").split(/[\\/]/);
  return parts[parts.length - 1] || repoRoot;
}

function buildRecentList(workspace: WorkspaceInfo | null): readonly string[] {
  if (!workspace) return [];
  const list = [...workspace.recent_workspaces];
  if (!list.includes(workspace.repo_root)) list.unshift(workspace.repo_root);
  return list;
}

export function WorkspaceSwitcher({
  workspace,
  disabled,
  onSwitchWorkspace,
  onOpenPicker,
}: WorkspaceSwitcherProps) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const recents = buildRecentList(workspace);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent): void => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === "Escape" && !e.isComposing && e.keyCode !== 229) setOpen(false);
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    <div ref={rootRef} className="relative flex items-center gap-1.5">
      <button
        type="button"
        disabled={disabled}
        title={workspace?.repo_root ?? "选择工作区"}
        onClick={() => setOpen((prev) => !prev)}
        className="flex max-w-[168px] items-center gap-1.5 overflow-hidden rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 py-1 text-xs transition hover:border-[var(--state-running)] disabled:cursor-not-allowed disabled:opacity-50 xl:max-w-64 xl:gap-2 xl:px-2.5"
      >
        <FolderIcon className="h-3.5 w-3.5 shrink-0 text-[var(--state-running)]" />
        <span className="min-w-0 truncate font-semibold text-[var(--text-primary)]">
          {workspace ? repoDisplayName(workspace.repo_root) : "未选择工作区"}
        </span>
        {workspace?.is_git_repo ? (
          <span className="max-w-24 shrink-0 truncate rounded bg-emerald-500/15 px-1.5 py-0.5 font-mono text-3xs font-medium text-[var(--state-completed)]">
            {workspace.branch ?? "HEAD"} · {workspace.head_commit?.slice(0, 7) ?? "init"}
          </span>
        ) : workspace ? (
          <span className="shrink-0 rounded bg-amber-500/15 px-1.5 py-0.5 text-3xs text-[var(--state-warning)]">
            非 Git 仓库
          </span>
        ) : null}
        <ChevronIcon
          className={`h-3 w-3 shrink-0 text-[var(--text-muted)] transition-transform ${
            open ? "rotate-90" : ""
          }`}
        />
      </button>

      {open && (
        <div className="absolute top-full left-0 z-40 mt-1.5 w-72 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-1.5 shadow-2xl">
          <div className="px-2 py-1 text-3xs font-medium tracking-wide text-[var(--text-muted)] uppercase">
            最近工作区
          </div>
          <div className="max-h-48 space-y-0.5 overflow-y-auto">
            {recents.map((item) => {
              const active = item === workspace?.repo_root;
              return (
                <button
                  key={item}
                  type="button"
                  disabled={disabled || active}
                  title={item}
                  onClick={() => {
                    setOpen(false);
                    if (!active) onSwitchWorkspace(item);
                  }}
                  className={`flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-left text-xs transition ${
                    active
                      ? "bg-[var(--bg-card)] font-medium text-[var(--state-running)]"
                      : "text-[var(--text-primary)] hover:bg-[var(--bg-card)]"
                  } disabled:opacity-60`}
                >
                  <span className="truncate">{repoDisplayName(item)}</span>
                  <span className="ml-2 max-w-28 truncate font-mono text-3xs text-[var(--text-muted)]">
                    {item}
                  </span>
                </button>
              );
            })}
          </div>
          <div className="mt-1 border-t border-[var(--border-hairline)] pt-1">
            <button
              type="button"
              disabled={disabled}
              onClick={() => {
                setOpen(false);
                onOpenPicker();
              }}
              className="flex w-full items-center gap-1.5 rounded-lg px-2 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-card)] disabled:opacity-50"
            >
              <FolderIcon className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
              浏览本地目录...
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
