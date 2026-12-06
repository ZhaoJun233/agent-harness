import { resolveAgentDisplayName } from "../hooks/useAgentAliases";
import {
  buildVisibleSlots,
  isSlotBusy,
  isSlotHiddenRunning,
  mergeSidebarSlots,
} from "../hooks/useWorkbenchLayout";
import type { AgentSlotState, CliPresetId } from "../types/protocol";
import { makeBusyKey, repoDisplayName, type WorkspaceSlice } from "../types/workspaces";
import { AgentTreeRow } from "./AgentTreeRow";
import { ChevronIcon, CloseIcon, FolderIcon } from "./Icons";
import { StatusDot } from "./StatusDot";

export interface WorkspaceTreeNodeProps {
  readonly slice: WorkspaceSlice;
  readonly isActive: boolean;
  readonly expanded: boolean;
  readonly filterQuery: string;
  readonly activeSlots?: readonly AgentSlotState[];
  readonly defaultPreset: CliPresetId;
  readonly aliases: Readonly<Record<string, string>>;
  readonly expandedAgentIds: readonly string[];
  readonly focusedAgentId: string;
  readonly renamingAgentId: string | null;
  readonly busyKeys: ReadonlySet<string>;
  readonly presetReady: boolean;
  readonly terminalOpen?: boolean;
  readonly repoOpenSlotIds?: readonly string[];
  readonly onToggleExpand: (workspaceId: string) => void;
  readonly onFocusWorkspace: (workspaceId: string) => void;
  readonly onCloseWorkspace: (workspaceId: string) => void;
  readonly onToggleAgentExpand: (agentId: string) => void;
  readonly onFocusAgent: (workspaceId: string, agentId: string) => void;
  readonly onStartRename: (workspaceId: string, agentId: string) => void;
  readonly onCommitRename: (
    agentId: string,
    nextName: string,
    targetRepoRoot?: string | null,
  ) => void;
  readonly onCancelRename: () => void;
  readonly onOpenMenu: (workspaceId: string, agentId: string, x: number, y: number) => void;
  readonly onBrowseFiles: (workspaceId: string, slot: AgentSlotState) => void;
  readonly onInspectDiff: (workspaceId: string, slot: AgentSlotState) => void;
  readonly onStartAgent: (workspaceId: string, agentId: string) => void;
  readonly onKillAgent: (workspaceId: string, agentId: string) => void;
}

function matchesQuery(value: string, query: string): boolean {
  if (!query) return true;
  return value.toLowerCase().includes(query.toLowerCase());
}

function filterWorkspaceSlots(
  slice: WorkspaceSlice,
  activeSlots: readonly AgentSlotState[] | undefined,
  defaultPreset: CliPresetId,
  aliases: Readonly<Record<string, string>>,
  query: string,
): readonly AgentSlotState[] {
  const slots = activeSlots
    ? mergeSidebarSlots(activeSlots, slice.agents)
    : buildVisibleSlots(slice.agents, Math.min(Math.max(2, slice.agents.length), 4), defaultPreset);
  return slots.filter((slot) => {
    const alias = resolveAgentDisplayName(slot.agent_id, aliases);
    return (
      matchesQuery(slot.agent_id, query) ||
      matchesQuery(alias, query) ||
      matchesQuery(slot.preset_id, query) ||
      matchesQuery(slice.summary.repo_root, query)
    );
  });
}

function WorkspaceNodeHeader(opts: {
  readonly props: WorkspaceTreeNodeProps;
  readonly repoName: string;
  readonly activeCount: number;
  readonly isBusy: boolean;
  readonly pendingApprovals: number;
}) {
  const { props, repoName, activeCount, isBusy, pendingApprovals } = opts;
  const { slice, isActive, expanded } = props;
  const wsId = slice.summary.workspace_id;
  const closing = props.busyKeys.has(`close:${wsId}`);

  return (
    <div className="flex items-center gap-1 px-1 py-1">
      <button
        type="button"
        aria-expanded={expanded}
        aria-label={expanded ? `折叠 ${repoName}` : `展开 ${repoName}`}
        onClick={() => props.onToggleExpand(wsId)}
        className="rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
      >
        <ChevronIcon className={`h-3 w-3 transition-transform ${expanded ? "rotate-90" : ""}`} />
      </button>

      <button
        type="button"
        title={slice.summary.repo_root}
        onClick={() => props.onFocusWorkspace(wsId)}
        className="flex min-w-0 flex-1 items-center gap-1.5 rounded-md px-1 py-0.5 text-left hover:bg-[var(--bg-elevated)]"
      >
        <FolderIcon
          className={`h-3.5 w-3.5 shrink-0 ${
            isActive ? "text-[var(--state-running)]" : "text-[var(--text-secondary)]"
          }`}
        />
        <span
          className={`truncate text-xs ${
            isActive
              ? "font-semibold text-[var(--text-primary)]"
              : "font-medium text-[var(--text-secondary)]"
          }`}
        >
          {repoName}
        </span>
        {slice.summary.branch && (
          <span className="max-w-16 shrink-0 truncate rounded bg-[var(--bg-canvas)] px-1 py-0 font-mono text-3xs text-[var(--text-muted)]">
            {slice.summary.branch}
          </span>
        )}
      </button>

      <div className="flex shrink-0 items-center gap-1 pr-0.5">
        {pendingApprovals > 0 && (
          <span
            data-workspace-approval-badge={wsId}
            title={`${pendingApprovals} 项待审批`}
            className="inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-rose-600 px-1 font-mono text-3xs font-bold text-white tabular-nums"
          >
            {pendingApprovals}
          </span>
        )}
        {isBusy ? (
          <StatusDot
            tone="running"
            pulse
            sizeClass="h-1.5 w-1.5"
            label={`${activeCount} 个活跃 Agent`}
          />
        ) : (
          <button
            type="button"
            disabled={closing}
            title={`关闭工作区 ${repoName}`}
            aria-label={`关闭工作区 ${repoName}`}
            onClick={() => props.onCloseWorkspace(wsId)}
            className="rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-elevated)] hover:text-[var(--state-danger)] disabled:opacity-40"
          >
            <CloseIcon className="h-3 w-3" />
          </button>
        )}
      </div>
    </div>
  );
}

export function WorkspaceTreeNode(props: WorkspaceTreeNodeProps) {
  const { slice, isActive, expanded, aliases } = props;
  const wsId = slice.summary.workspace_id;
  const query = props.filterQuery.trim();
  const repoName = repoDisplayName(slice.summary.repo_root);
  const filteredSlots = filterWorkspaceSlots(
    slice,
    props.activeSlots,
    props.defaultPreset,
    aliases,
    query,
  );

  if (query && filteredSlots.length === 0 && !matchesQuery(slice.summary.repo_root, query)) {
    return null;
  }

  const activeCount = slice.loaded
    ? slice.agents.filter(isSlotBusy).length
    : slice.summary.active_agents;
  const isBusy = slice.orchestratorRunning || activeCount > 0;
  const pendingApprovals = slice.loaded
    ? slice.approvals.length
    : Math.max(slice.approvals.length, slice.summary.pending_approvals);
  const openIds = props.repoOpenSlotIds ?? filteredSlots.map((s) => s.agent_id);
  const terminalOpen = props.terminalOpen ?? true;
  const busyFor = (id: string) =>
    props.busyKeys.has(makeBusyKey(wsId, `start-${id}`)) ||
    props.busyKeys.has(makeBusyKey(wsId, `kill-${id}`));

  return (
    <div
      data-workspace-node={wsId}
      className={`rounded-lg border transition ${
        isActive ? "border-[var(--border-subtle)] bg-[var(--bg-elevated)]/45" : "border-transparent"
      }`}
    >
      <WorkspaceNodeHeader
        props={props}
        repoName={repoName}
        activeCount={activeCount}
        isBusy={isBusy}
        pendingApprovals={pendingApprovals}
      />

      {expanded && (
        <div role="tree" aria-label={`${repoName} 智能体`} className="space-y-1 pb-1.5 pl-3 pr-1">
          {filteredSlots.map((slot) => (
            <AgentTreeRow
              key={`${wsId}:${slot.agent_id}`}
              slot={slot}
              task={slice.tasks.find((t) => t.task_id === slot.current_task_id) ?? null}
              aliases={aliases}
              focused={isActive && props.focusedAgentId === slot.agent_id}
              expanded={isActive && props.expandedAgentIds.includes(slot.agent_id)}
              editing={isActive && props.renamingAgentId === slot.agent_id}
              busy={busyFor(slot.agent_id)}
              canStart={props.presetReady && !slice.orchestratorRunning}
              backgroundRunning={isSlotHiddenRunning(slot, {
                isActiveWorkspace: isActive,
                terminalOpen,
                openSlotIds: openIds,
              })}
              onFocus={(id) => props.onFocusAgent(wsId, id)}
              onToggleExpand={(id) => {
                if (!isActive) props.onFocusAgent(wsId, id);
                props.onToggleAgentExpand(id);
              }}
              onStartRename={(id) => props.onStartRename(wsId, id)}
              onCommitRename={(id, name) => props.onCommitRename(id, name, slice.summary.repo_root)}
              onCancelRename={props.onCancelRename}
              onOpenMenu={(id, x, y) => props.onOpenMenu(wsId, id, x, y)}
              onBrowseFiles={(target) => props.onBrowseFiles(wsId, target)}
              onInspectDiff={(target) => props.onInspectDiff(wsId, target)}
              onStart={(id) => props.onStartAgent(wsId, id)}
              onKill={(id) => props.onKillAgent(wsId, id)}
            />
          ))}
          {filteredSlots.length === 0 && (
            <p className="px-2 py-1 text-2xs text-[var(--text-muted)]">无匹配的 Agent 槽位</p>
          )}
        </div>
      )}
    </div>
  );
}
