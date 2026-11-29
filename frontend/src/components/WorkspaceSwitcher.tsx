import { useEffect, useRef, useState } from "react";
import type { WorkspaceInfo } from "../types/protocol";
import { repoDisplayName, type WorkspaceSummary } from "../types/workspaces";
import { ChevronIcon, FolderIcon } from "./Icons";
import { StatusDot } from "./StatusDot";

export { repoDisplayName };

export interface WorkspaceSwitcherProps {
  readonly workspace: WorkspaceInfo | null;
  readonly workspaces?: readonly WorkspaceSummary[];
  readonly recentWorkspaces?: readonly string[];
  readonly disabled: boolean;
  readonly onFocusWorkspace: (workspaceId: string) => void;
  readonly onOpenWorkspace: (repoRoot: string) => void;
  readonly onOpenPicker: () => void;
}

export function WorkspaceSwitcher({
  workspace,
  workspaces = [],
  recentWorkspaces = [],
  disabled,
  onFocusWorkspace,
  onOpenWorkspace,
  onOpenPicker,
}: WorkspaceSwitcherProps) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const openRoots = new Set(workspaces.map((item) => item.repo_root));
  const unopenedRecents = recentWorkspaces.filter((item) => !openRoots.has(item));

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
        title={workspace?.repo_root ?? "选择工作区"}
        onClick={() => setOpen((prev) => !prev)}
        className="flex max-w-[168px] items-center gap-1.5 overflow-hidden rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 py-1 text-xs transition hover:border-[var(--state-running)] xl:max-w-64 xl:gap-2 xl:px-2.5"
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
        <div className="absolute top-full left-0 z-40 mt-1.5 w-76 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-1.5 shadow-2xl">
          {workspaces.length > 0 && (
            <>
              <div className="px-2 py-1 text-3xs font-medium tracking-wide text-[var(--text-muted)] uppercase">
                已打开工作区 ({workspaces.length})
              </div>
              <div className="max-h-40 space-y-0.5 overflow-y-auto">
                {workspaces.map((item) => {
                  const active = item.workspace_id === workspace?.workspace_id;
                  const busy = item.orchestrator_running || item.active_agents > 0;
                  return (
                    <button
                      key={item.workspace_id}
                      type="button"
                      title={item.repo_root}
                      onClick={() => {
                        setOpen(false);
                        if (!active) onFocusWorkspace(item.workspace_id);
                      }}
                      className={`flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-xs transition ${
                        active
                          ? "bg-[var(--bg-card)] font-medium text-[var(--state-running)]"
                          : "text-[var(--text-primary)] hover:bg-[var(--bg-card)]"
                      }`}
                    >
                      <span className="truncate">{repoDisplayName(item.repo_root)}</span>
                      <span className="flex shrink-0 items-center gap-1.5">
                        {item.pending_approvals > 0 && (
                          <span className="rounded-full bg-rose-600 px-1.5 py-0 font-mono text-3xs font-bold text-white">
                            {item.pending_approvals}
                          </span>
                        )}
                        {busy && (
                          <StatusDot tone="running" pulse sizeClass="h-1.5 w-1.5" label="运行中" />
                        )}
                        {item.branch && (
                          <span className="max-w-16 truncate font-mono text-3xs text-[var(--text-muted)]">
                            {item.branch}
                          </span>
                        )}
                      </span>
                    </button>
                  );
                })}
              </div>
            </>
          )}

          {unopenedRecents.length > 0 && (
            <div className="mt-1 border-t border-[var(--border-hairline)] pt-1">
              <div className="px-2 py-1 text-3xs font-medium tracking-wide text-[var(--text-muted)] uppercase">
                最近工作区
              </div>
              <div className="max-h-32 space-y-0.5 overflow-y-auto">
                {unopenedRecents.map((item) => (
                  <button
                    key={item}
                    type="button"
                    disabled={disabled}
                    title={item}
                    onClick={() => {
                      setOpen(false);
                      onOpenWorkspace(item);
                    }}
                    className="flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-left text-xs text-[var(--text-primary)] transition hover:bg-[var(--bg-card)] disabled:opacity-50"
                  >
                    <span className="truncate">{repoDisplayName(item)}</span>
                    <span className="ml-2 max-w-28 truncate font-mono text-3xs text-[var(--text-muted)]">
                      {item}
                    </span>
                  </button>
                ))}
              </div>
            </div>
          )}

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
              <FolderIcon className="h-3.5 w-3.5 text-[var(--text-secondary)]" />+ 打开新仓库...
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
