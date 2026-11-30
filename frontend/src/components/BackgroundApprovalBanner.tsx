import type { BackgroundApprovalSummary } from "../types/workspaces";
import { StatusDot } from "./StatusDot";

export interface BackgroundApprovalBannerProps {
  readonly items: readonly BackgroundApprovalSummary[];
  readonly onFocusWorkspace: (workspaceId: string, agentId?: string) => void;
}

export function BackgroundApprovalBanner({
  items,
  onFocusWorkspace,
}: BackgroundApprovalBannerProps) {
  if (items.length === 0) return null;
  const totalCount = items.reduce((sum, item) => sum + item.approvalCount, 0);

  return (
    <div
      role="status"
      aria-live="polite"
      data-background-approval-banner="true"
      className="flex flex-wrap items-center justify-between gap-2 border-t border-amber-500/35 bg-amber-500/12 px-3 py-1.5 text-xs text-[var(--state-warning)]"
    >
      <div className="flex items-center gap-2 font-medium">
        <StatusDot tone="warning" pulse label="后台仓库待审批" />
        <span>后台仓库有 {totalCount} 项高风险操作等待审批，点击切仓查看：</span>
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        {items.map((item) => (
          <button
            key={item.workspaceId}
            type="button"
            title={
              item.firstApproval
                ? `${item.repoName} · ${item.firstApproval.agent_id}: ${item.firstApproval.command}`
                : `切换至 ${item.repoName} 审批`
            }
            onClick={() => onFocusWorkspace(item.workspaceId, item.firstApproval?.agent_id)}
            className="inline-flex items-center gap-1.5 rounded-md border border-amber-500/45 bg-[var(--bg-card)] px-2 py-0.5 text-2xs font-semibold text-[var(--text-primary)] transition hover:border-amber-400 hover:bg-[var(--bg-elevated)]"
          >
            <span className="max-w-36 truncate">{item.repoName}</span>
            <span className="rounded-full bg-rose-600 px-1.5 py-0 text-3xs font-bold text-white tabular-nums">
              {item.approvalCount}
            </span>
          </button>
        ))}
      </div>
    </div>
  );
}
