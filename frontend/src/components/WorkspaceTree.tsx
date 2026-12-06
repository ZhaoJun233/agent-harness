import { useState } from "react";
import type { RepoLayoutPrefs } from "../hooks/layoutPrefsSchema";
import { resolveRepoLayoutPrefs } from "../hooks/terminalSplitLayout";
import type { AgentSlotState, CliPresetId } from "../types/protocol";
import { repoDisplayName, type WorkspaceSlice } from "../types/workspaces";
import { ChevronIcon } from "./Icons";
import { WorkspaceTreeNode } from "./WorkspaceTreeNode";

export interface WorkspaceTreeProps {
  readonly workspaceOrder: readonly string[];
  readonly workspacesById: Readonly<Record<string, WorkspaceSlice>>;
  readonly activeWorkspaceId: string | null;
  readonly activeSlots: readonly AgentSlotState[];
  readonly recentWorkspaces: readonly string[];
  readonly defaultPreset: CliPresetId;
  readonly aliasesByRepo: Readonly<Record<string, Readonly<Record<string, string>>>>;
  readonly filterQuery: string;
  readonly expandedRecent: boolean;
  readonly expandedAgentIds: readonly string[];
  readonly focusedAgentId: string;
  readonly renamingAgentId: string | null;
  readonly busyKeys: ReadonlySet<string>;
  readonly presetReady: boolean;
  readonly openingWorkspace: boolean;
  readonly terminalOpen?: boolean;
  readonly byRepo?: Readonly<Record<string, RepoLayoutPrefs>>;
  readonly onToggleRecent: () => void;
  readonly onToggleAgentExpand: (agentId: string) => void;
  readonly onFocusWorkspace: (workspaceId: string) => void;
  readonly onCloseWorkspace: (workspaceId: string) => void;
  readonly onOpenWorkspace: (repoRoot: string) => void;
  readonly onOpenPicker: () => void;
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

export function WorkspaceTree(props: WorkspaceTreeProps) {
  const { workspaceOrder, workspacesById, activeWorkspaceId, recentWorkspaces, filterQuery } =
    props;
  const [collapsedIds, setCollapsedIds] = useState<ReadonlySet<string>>(() => new Set());
  const query = filterQuery.trim();

  const toggleWorkspaceExpand = (wsId: string): void => {
    setCollapsedIds((prev) => {
      const next = new Set(prev);
      if (next.has(wsId)) next.delete(wsId);
      else next.add(wsId);
      return next;
    });
  };

  const openRoots = new Set(
    workspaceOrder.map((id) => workspacesById[id]?.summary.repo_root).filter(Boolean),
  );
  const recentOthers = recentWorkspaces.filter(
    (item) => !openRoots.has(item) && matchesQuery(item, query),
  );

  return (
    <section className="border-b border-[var(--border-hairline)] px-2.5 py-2">
      <div className="mb-1.5 flex items-center justify-between gap-2 px-1">
        <span className="text-2xs font-semibold tracking-wide text-[var(--text-secondary)]">
          工作区 ({workspaceOrder.length})
        </span>
        <button
          type="button"
          disabled={props.openingWorkspace}
          onClick={props.onOpenPicker}
          className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 py-0.5 text-3xs font-medium text-[var(--text-primary)] transition hover:border-[var(--state-running)] disabled:opacity-45"
        >
          + 打开仓库
        </button>
      </div>

      <div className="space-y-1">
        {workspaceOrder.map((wsId) => {
          const slice = workspacesById[wsId];
          if (!slice) return null;
          const isActive = wsId === activeWorkspaceId;
          const repoAliases = Object.hasOwn(props.aliasesByRepo, slice.summary.repo_root)
            ? (props.aliasesByRepo[slice.summary.repo_root] ?? {})
            : {};
          const repoOpenSlotIds = resolveRepoLayoutPrefs(
            props.byRepo ?? {},
            slice.summary.repo_root,
            isActive
              ? props.activeSlots.length || 2
              : Math.min(Math.max(2, slice.agents.length), 4),
          ).openSlotIds;
          return (
            <WorkspaceTreeNode
              key={wsId}
              slice={slice}
              isActive={isActive}
              expanded={!collapsedIds.has(wsId)}
              filterQuery={filterQuery}
              activeSlots={isActive ? props.activeSlots : undefined}
              defaultPreset={props.defaultPreset}
              aliases={repoAliases}
              expandedAgentIds={props.expandedAgentIds}
              focusedAgentId={props.focusedAgentId}
              renamingAgentId={props.renamingAgentId}
              busyKeys={props.busyKeys}
              presetReady={props.presetReady}
              terminalOpen={props.terminalOpen}
              repoOpenSlotIds={repoOpenSlotIds}
              onToggleExpand={toggleWorkspaceExpand}
              onFocusWorkspace={props.onFocusWorkspace}
              onCloseWorkspace={props.onCloseWorkspace}
              onToggleAgentExpand={props.onToggleAgentExpand}
              onFocusAgent={props.onFocusAgent}
              onStartRename={props.onStartRename}
              onCommitRename={props.onCommitRename}
              onCancelRename={props.onCancelRename}
              onOpenMenu={props.onOpenMenu}
              onBrowseFiles={props.onBrowseFiles}
              onInspectDiff={props.onInspectDiff}
              onStartAgent={props.onStartAgent}
              onKillAgent={props.onKillAgent}
            />
          );
        })}
        {workspaceOrder.length === 0 && (
          <p className="px-2 py-2 text-center text-2xs text-[var(--text-muted)]">
            暂未打开仓库，点击「+ 打开仓库」挂载工作区。
          </p>
        )}
      </div>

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
                  disabled={props.openingWorkspace}
                  title={`挂载打开 ${repo}`}
                  onClick={() => props.onOpenWorkspace(repo)}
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
