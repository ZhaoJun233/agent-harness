import { isSlotBusy } from "../hooks/useWorkbenchLayout";
import { repoDisplayName, type WorkspaceSlice } from "../types/workspaces";
import { CloseIcon, FolderIcon } from "./Icons";
import { StatusDot } from "./StatusDot";

function resolveCompactWorkspaceStatus(slice: WorkspaceSlice) {
  const activeAgents = slice.loaded
    ? slice.agents.filter(isSlotBusy).length
    : slice.summary.active_agents;
  const orchestratorBusy = slice.loaded
    ? slice.orchestratorRunning
    : slice.summary.orchestrator_running;
  const approvals = slice.loaded
    ? slice.approvals.length
    : Math.max(slice.approvals.length, slice.summary.pending_approvals);
  return { busy: activeAgents > 0 || orchestratorBusy, approvals };
}

export function CompactWorkspaceHeaderList(props: {
  readonly workspaceOrder: readonly string[];
  readonly workspacesById: Readonly<Record<string, WorkspaceSlice>>;
  readonly activeWorkspaceId: string | null;
  readonly filterQuery: string;
  readonly openingWorkspace: boolean;
  readonly onFocusWorkspace: (workspaceId: string) => void;
  readonly onCloseWorkspace: (workspaceId: string) => void;
  readonly onOpenPicker: () => void;
}) {
  const q = props.filterQuery.trim().toLowerCase();
  const visibleIds = props.workspaceOrder.filter((id) => {
    const slice = props.workspacesById[id];
    if (!slice) return false;
    if (!q) return true;
    const name = repoDisplayName(slice.summary.repo_root).toLowerCase();
    return name.includes(q) || slice.summary.repo_root.toLowerCase().includes(q);
  });

  return (
    <div
      data-workspace-compact-list="true"
      className="shrink-0 border-b border-[var(--border-hairline)] px-2 py-1.5"
    >
      <div className="mb-1 flex items-center justify-between px-1">
        <span className="text-3xs font-medium tracking-wide text-[var(--text-muted)]">
          工作区 ({props.workspaceOrder.length})
        </span>
        <button
          type="button"
          disabled={props.openingWorkspace}
          onClick={props.onOpenPicker}
          className="ui-transition rounded px-1.5 py-0.5 text-3xs text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] disabled:opacity-50"
        >
          + 打开仓库
        </button>
      </div>
      <div className="space-y-0.5">
        {visibleIds.map((wsId) => {
          const slice = props.workspacesById[wsId];
          if (!slice) return null;
          const active = wsId === props.activeWorkspaceId;
          const { busy, approvals } = resolveCompactWorkspaceStatus(slice);
          const name = repoDisplayName(slice.summary.repo_root);
          return (
            <div
              key={wsId}
              data-workspace-node={wsId}
              className={`ui-transition group flex items-center gap-1.5 rounded-md px-1.5 py-1 text-xs ${
                active
                  ? "bg-[var(--bg-elevated)] text-[var(--text-primary)]"
                  : "text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)]/60"
              }`}
            >
              <button
                type="button"
                title={slice.summary.repo_root}
                onClick={() => props.onFocusWorkspace(wsId)}
                className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
              >
                <FolderIcon className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                <span className="min-w-0 flex-1 truncate font-medium">{name}</span>
                {busy && <StatusDot tone="running" pulse label="运行中" />}
                {approvals > 0 && (
                  <span className="shrink-0 rounded-full bg-amber-500/20 px-1.5 font-mono text-3xs text-[var(--state-warning)]">
                    {approvals}
                  </span>
                )}
              </button>
              <button
                type="button"
                aria-label={`关闭工作区 ${name}`}
                onClick={() => props.onCloseWorkspace(wsId)}
                className="opacity-0 transition hover:text-[var(--state-danger)] group-hover:opacity-100"
              >
                <CloseIcon className="h-3 w-3" />
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );
}
