import { useRef, useState } from "react";
import {
  SIDEBAR_TREE_DEFAULT_RATIO,
  SIDEBAR_TREE_MAX_RATIO,
  SIDEBAR_TREE_MIN_RATIO,
} from "../hooks/layoutPrefsSchema";
import { resolveAgentDisplayName } from "../hooks/useAgentAliases";
import type { LayoutPreferencesHandle } from "../hooks/useLayoutPreferences";
import { useSplitResize } from "../hooks/useSplitResize";
import { buildVisibleSlots } from "../hooks/useWorkbenchLayout";
import type { AgentSlotState, CliPresetId, TaskSpec } from "../types/protocol";
import type { WorkspaceSlice } from "../types/workspaces";
import { AgentContextMenu, type AgentContextMenuState } from "./AgentContextMenu";
import { SplitSash } from "./SplitSash";
import { TaskBoard } from "./TaskBoard";
import { WorkspaceTree } from "./WorkspaceTree";

export interface WorkspaceSidebarProps {
  readonly layout: LayoutPreferencesHandle;
  readonly width?: number;
  readonly hasExternalSash?: boolean;
  readonly forceCollapsed?: boolean;
  readonly workspaceOrder: readonly string[];
  readonly workspacesById: Readonly<Record<string, WorkspaceSlice>>;
  readonly activeWorkspaceId: string | null;
  readonly recentWorkspaces: readonly string[];
  readonly defaultPreset: CliPresetId;
  readonly slots: readonly AgentSlotState[];
  readonly tasks: readonly TaskSpec[];
  readonly aliases: Readonly<Record<string, string>>;
  readonly aliasesByRepo: Readonly<Record<string, Readonly<Record<string, string>>>>;
  readonly focusedAgentId: string;
  readonly renamingAgentId: string | null;
  readonly busyKeys: ReadonlySet<string>;
  readonly presetReady: boolean;
  readonly openingWorkspace: boolean;
  readonly onFocusWorkspace: (workspaceId: string) => void;
  readonly onCloseWorkspace: (workspaceId: string) => void;
  readonly onOpenWorkspace: (repoRoot: string) => void;
  readonly onOpenPicker: () => void;
  readonly onFocusAgent: (workspaceId: string, agentId: string) => void;
  readonly onStartRename: (workspaceId: string, agentId: string) => void;
  readonly onCommitRename: (id: string, name: string, targetRepoRoot?: string | null) => void;
  readonly onCancelRename: () => void;
  readonly onResetAlias: (agentId: string, targetRepoRoot?: string | null) => void;
  readonly onBrowseFiles: (workspaceId: string, slot: AgentSlotState) => void;
  readonly onInspectDiff: (workspaceId: string, slot: AgentSlotState) => void;
  readonly onStartAgent: (workspaceId: string, agentId: string) => void;
  readonly onKillAgent: (workspaceId: string, agentId: string) => void;
  readonly onNewTask: () => void;
  readonly onDeleteTask: (taskId: string) => void;
  readonly onRetryTask: (task: TaskSpec) => void;
  readonly onInspectTask: (task: TaskSpec) => void;
  readonly onMenuOpenChange?: (open: boolean) => void;
}

function resolveMenuContext(
  menu: (AgentContextMenuState & { readonly wsId: string }) | null,
  props: WorkspaceSidebarProps,
) {
  if (!menu) return { slot: null, repoRoot: null, repoAliases: {}, canStart: false };
  const slice = props.workspacesById[menu.wsId] ?? null;
  const repoRoot = slice?.summary.repo_root ?? null;
  const repoAliases =
    repoRoot && Object.hasOwn(props.aliasesByRepo, repoRoot)
      ? (props.aliasesByRepo[repoRoot] ?? {})
      : {};
  const candidates =
    menu.wsId === props.activeWorkspaceId
      ? props.slots
      : slice
        ? buildVisibleSlots(
            slice.agents,
            Math.min(Math.max(2, slice.agents.length), 4),
            props.defaultPreset,
          )
        : [];
  return {
    slot:
      candidates.find((s) => s.agent_id === menu.agentId) ??
      slice?.agents.find((s) => s.agent_id === menu.agentId) ??
      null,
    repoRoot,
    repoAliases,
    canStart: props.presetReady && Boolean(slice && !slice.orchestratorRunning),
  };
}

export function WorkspaceSidebar(props: WorkspaceSidebarProps) {
  const { layout, slots, aliases, onMenuOpenChange } = props;
  const { prefs, patchPrefs, toggleAgentExpanded } = layout;
  const [filterQuery, setFilterQuery] = useState("");
  const [menu, setMenu] = useState<(AgentContextMenuState & { readonly wsId: string }) | null>(
    null,
  );
  const splitBodyRef = useRef<HTMLDivElement | null>(null);

  const treeResize = useSplitResize({
    axis: "row",
    value: prefs.sidebarTreeRatio,
    min: SIDEBAR_TREE_MIN_RATIO,
    max: SIDEBAR_TREE_MAX_RATIO,
    getScale: () => splitBodyRef.current?.clientHeight || 500,
    step: 0.05,
    onCommit: (nextRatio) => patchPrefs((prev) => ({ ...prev, sidebarTreeRatio: nextRatio })),
    onReset: () =>
      patchPrefs((prev) => ({ ...prev, sidebarTreeRatio: SIDEBAR_TREE_DEFAULT_RATIO })),
  });

  const updateMenu = (next: (AgentContextMenuState & { readonly wsId: string }) | null): void => {
    setMenu(next);
    onMenuOpenChange?.(next !== null);
  };

  if (props.forceCollapsed || !prefs.sidebarOpen) return null;

  const menuCtx = resolveMenuContext(menu, props);
  const effectiveRatio = treeResize.liveValue ?? prefs.sidebarTreeRatio;
  const treePct = `${Math.round(effectiveRatio * 100)}%`;

  return (
    <aside
      data-workspace-sidebar="true"
      style={{ width: `${props.width ?? prefs.sidebarWidth}px` }}
      className={`relative flex h-full shrink-0 flex-col bg-[var(--bg-sidebar)] ${
        props.hasExternalSash ? "" : "border-r border-[var(--border-hairline)]"
      }`}
    >
      <div className="shrink-0 border-b border-[var(--border-hairline)] px-2.5 py-2">
        <input
          type="search"
          aria-label="筛选工作区或 Agent"
          placeholder="筛选工作区 / Agent..."
          value={filterQuery}
          onChange={(e) => setFilterQuery(e.target.value)}
          className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)]"
        />
      </div>

      <div ref={splitBodyRef} className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <div
          style={prefs.expandedTaskBoard ? { height: treePct } : undefined}
          className={
            prefs.expandedTaskBoard
              ? "min-h-0 shrink-0 overflow-y-auto"
              : "min-h-0 flex-1 overflow-y-auto"
          }
        >
          <WorkspaceTree
            workspaceOrder={props.workspaceOrder}
            workspacesById={props.workspacesById}
            activeWorkspaceId={props.activeWorkspaceId}
            activeSlots={slots}
            recentWorkspaces={props.recentWorkspaces}
            defaultPreset={props.defaultPreset}
            aliasesByRepo={props.aliasesByRepo}
            filterQuery={filterQuery}
            expandedRecent={prefs.expandedRecentWorkspaces}
            expandedAgentIds={prefs.expandedAgentIds}
            focusedAgentId={props.focusedAgentId}
            renamingAgentId={props.renamingAgentId}
            busyKeys={props.busyKeys}
            presetReady={props.presetReady}
            openingWorkspace={props.openingWorkspace}
            terminalOpen={prefs.terminalOpen}
            byRepo={prefs.byRepo}
            onToggleRecent={() =>
              patchPrefs((prev) => ({
                ...prev,
                expandedRecentWorkspaces: !prev.expandedRecentWorkspaces,
              }))
            }
            onToggleAgentExpand={toggleAgentExpanded}
            onFocusWorkspace={props.onFocusWorkspace}
            onCloseWorkspace={props.onCloseWorkspace}
            onOpenWorkspace={props.onOpenWorkspace}
            onOpenPicker={props.onOpenPicker}
            onFocusAgent={props.onFocusAgent}
            onStartRename={props.onStartRename}
            onCommitRename={props.onCommitRename}
            onCancelRename={props.onCancelRename}
            onOpenMenu={(wsId, agentId, x, y) => updateMenu({ wsId, agentId, x, y })}
            onBrowseFiles={props.onBrowseFiles}
            onInspectDiff={props.onInspectDiff}
            onStartAgent={props.onStartAgent}
            onKillAgent={props.onKillAgent}
          />
        </div>

        {prefs.expandedTaskBoard && (
          <SplitSash
            axis="row"
            label="调整仓库树与任务队列高度比例"
            valueNow={Math.round(effectiveRatio * 100)}
            valueMin={Math.round(SIDEBAR_TREE_MIN_RATIO * 100)}
            valueMax={Math.round(SIDEBAR_TREE_MAX_RATIO * 100)}
            valueText={treePct}
            dragging={treeResize.dragging}
            badgeText={treePct}
            onPointerDown={treeResize.handlePointerDown}
            onDoubleClick={treeResize.handleDoubleClick}
            onKeyDown={treeResize.handleKeyDown}
          />
        )}

        <TaskBoard
          workspaceId={props.activeWorkspaceId}
          tasks={props.tasks}
          busyKeys={props.busyKeys}
          expanded={prefs.expandedTaskBoard}
          agentAliases={aliases}
          focusedAgentId={props.focusedAgentId}
          onToggleExpand={() =>
            patchPrefs((prev) => ({ ...prev, expandedTaskBoard: !prev.expandedTaskBoard }))
          }
          onFocusAgent={(agentId) => {
            if (props.activeWorkspaceId) props.onFocusAgent(props.activeWorkspaceId, agentId);
          }}
          onNewTask={props.onNewTask}
          onDeleteTask={props.onDeleteTask}
          onRetryTask={props.onRetryTask}
          onInspectTask={props.onInspectTask}
        />
      </div>

      <AgentContextMenu
        menu={menu}
        slot={menuCtx.slot}
        displayName={
          menuCtx.slot ? resolveAgentDisplayName(menuCtx.slot.agent_id, menuCtx.repoAliases) : ""
        }
        hasAlias={Boolean(menuCtx.slot && menuCtx.repoAliases[menuCtx.slot.agent_id])}
        canStart={menuCtx.canStart}
        onClose={() => updateMenu(null)}
        onFocus={(id) => menu && props.onFocusAgent(menu.wsId, id)}
        onRename={(id) => menu && props.onStartRename(menu.wsId, id)}
        onResetAlias={(id) => props.onResetAlias(id, menuCtx.repoRoot)}
        onBrowseFiles={(slot) => menu && props.onBrowseFiles(menu.wsId, slot)}
        onInspectDiff={(slot) => menu && props.onInspectDiff(menu.wsId, slot)}
        onStart={(id) => menu && props.onStartAgent(menu.wsId, id)}
        onKill={(id) => menu && props.onKillAgent(menu.wsId, id)}
      />
    </aside>
  );
}
