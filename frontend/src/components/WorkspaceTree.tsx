import { resolveAgentDisplayName } from "../hooks/useAgentAliases";
import type { AgentSlotState, TaskSpec, WorkspaceInfo } from "../types/protocol";
import { AgentTreeRow } from "./AgentTreeRow";
import { ChevronIcon, FolderIcon } from "./Icons";
import { repoDisplayName } from "./WorkspaceSwitcher";

export interface WorkspaceTreeProps {
  readonly workspace: WorkspaceInfo | null;
  readonly slots: readonly AgentSlotState[];
  readonly tasks: readonly TaskSpec[];
  readonly aliases: Readonly<Record<string, string>>;
  readonly filterQuery: string;
  readonly expandedActiveTree: boolean;
  readonly expandedRecent: boolean;
  readonly expandedAgentIds: readonly string[];
  readonly focusedAgentId: string;
  readonly renamingAgentId: string | null;
  readonly busyKeys: ReadonlySet<string>;
  readonly canStart: boolean;
  readonly switchDisabled: boolean;
  readonly onToggleActiveTree: () => void;
  readonly onToggleRecent: () => void;
  readonly onToggleAgentExpand: (agentId: string) => void;
  readonly onFocusAgent: (agentId: string) => void;
  readonly onStartRename: (agentId: string) => void;
  readonly onCommitRename: (agentId: string, nextName: string) => void;
  readonly onCancelRename: () => void;
  readonly onOpenMenu: (agentId: string, x: number, y: number) => void;
  readonly onBrowseFiles: (slot: AgentSlotState) => void;
  readonly onInspectDiff: (slot: AgentSlotState) => void;
  readonly onStartAgent: (agentId: string) => void;
  readonly onKillAgent: (agentId: string) => void;
  readonly onSwitchWorkspace: (repoRoot: string) => void;
}

function matchesQuery(value: string, query: string): boolean {
  if (!query) return true;
  return value.toLowerCase().includes(query.toLowerCase());
}

export function WorkspaceTree(props: WorkspaceTreeProps) {
  const { workspace, slots, tasks, aliases, filterQuery } = props;
  const query = filterQuery.trim();
  const recentOthers = (workspace?.recent_workspaces ?? []).filter(
    (item) => item !== workspace?.repo_root && matchesQuery(item, query),
  );
  const filteredSlots = slots.filter((slot) => {
    const alias = resolveAgentDisplayName(slot.agent_id, aliases);
    return (
      matchesQuery(slot.agent_id, query) ||
      matchesQuery(alias, query) ||
      matchesQuery(slot.preset_id, query) ||
      matchesQuery(workspace?.repo_root ?? "", query)
    );
  });

  return (
    <section className="border-b border-[var(--border-hairline)] px-2.5 py-2">
      <button
        type="button"
        aria-expanded={props.expandedActiveTree}
        onClick={props.onToggleActiveTree}
        className="flex w-full items-center justify-between gap-1.5 rounded-md px-1.5 py-1 text-left hover:bg-[var(--bg-elevated)]"
      >
        <div className="flex min-w-0 items-center gap-1.5">
          <ChevronIcon
            className={`h-3 w-3 text-[var(--text-muted)] transition-transform ${
              props.expandedActiveTree ? "rotate-90" : ""
            }`}
          />
          <FolderIcon className="h-3.5 w-3.5 text-[var(--state-running)]" />
          <span className="truncate text-xs font-semibold text-[var(--text-primary)]">
            {workspace ? repoDisplayName(workspace.repo_root) : "当前工作区"}
          </span>
        </div>
        <span className="shrink-0 font-mono text-3xs text-[var(--text-muted)] tabular-nums">
          {filteredSlots.length}/{slots.length}
        </span>
      </button>

      {props.expandedActiveTree && (
        <div role="tree" aria-label="活跃工作区智能体" className="mt-1.5 space-y-1 pl-1">
          {filteredSlots.map((slot) => {
            const task = slot.current_task_id
              ? (tasks.find((t) => t.task_id === slot.current_task_id) ?? null)
              : null;
            return (
              <AgentTreeRow
                key={slot.agent_id}
                slot={slot}
                task={task}
                aliases={aliases}
                focused={props.focusedAgentId === slot.agent_id}
                expanded={props.expandedAgentIds.includes(slot.agent_id)}
                editing={props.renamingAgentId === slot.agent_id}
                busy={
                  props.busyKeys.has(`start-${slot.agent_id}`) ||
                  props.busyKeys.has(`kill-${slot.agent_id}`)
                }
                canStart={props.canStart}
                onFocus={props.onFocusAgent}
                onToggleExpand={props.onToggleAgentExpand}
                onStartRename={props.onStartRename}
                onCommitRename={props.onCommitRename}
                onCancelRename={props.onCancelRename}
                onOpenMenu={props.onOpenMenu}
                onBrowseFiles={props.onBrowseFiles}
                onInspectDiff={props.onInspectDiff}
                onStart={props.onStartAgent}
                onKill={props.onKillAgent}
              />
            );
          })}
          {filteredSlots.length === 0 && (
            <p className="px-2 py-1.5 text-2xs text-[var(--text-muted)]">无匹配的 Agent 槽位</p>
          )}
        </div>
      )}

      {recentOthers.length > 0 && (
        <div className="mt-2 border-t border-[var(--border-hairline)] pt-1.5">
          <button
            type="button"
            aria-expanded={props.expandedRecent}
            onClick={props.onToggleRecent}
            className="flex w-full items-center justify-between rounded-md px-1.5 py-1 text-left text-2xs font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)]"
          >
            <span className="flex items-center gap-1">
              <ChevronIcon
                className={`h-3 w-3 text-[var(--text-muted)] transition-transform ${
                  props.expandedRecent ? "rotate-90" : ""
                }`}
              />
              最近工作区
            </span>
            <span className="font-mono text-3xs text-[var(--text-muted)] tabular-nums">
              {recentOthers.length}
            </span>
          </button>

          {props.expandedRecent && (
            <div className="mt-1 space-y-0.5 pl-3">
              {recentOthers.map((repo) => (
                <button
                  key={repo}
                  type="button"
                  disabled={props.switchDisabled}
                  title={props.switchDisabled ? "有运行中任务时禁止切换仓库" : repo}
                  onClick={() => props.onSwitchWorkspace(repo)}
                  className="flex w-full items-center justify-between rounded-md px-2 py-1 text-left text-2xs text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-45"
                >
                  <span className="truncate">{repoDisplayName(repo)}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
