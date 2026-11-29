import { useEffect, useRef, useState } from "react";
import { resolveAgentDisplayName } from "../hooks/useAgentAliases";
import { clampNumber, type LayoutPreferencesHandle } from "../hooks/useLayoutPreferences";
import { buildVisibleSlots } from "../hooks/useWorkbenchLayout";
import type { AgentSlotState, CliPresetId, TaskSpec } from "../types/protocol";
import type { WorkspaceSlice } from "../types/workspaces";
import { AgentContextMenu, type AgentContextMenuState } from "./AgentContextMenu";
import { TaskBoard } from "./TaskBoard";
import { WorkspaceTree } from "./WorkspaceTree";

export interface WorkspaceSidebarProps {
  readonly layout: LayoutPreferencesHandle;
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
  readonly onCommitRename: (
    agentId: string,
    nextName: string,
    targetRepoRoot?: string | null,
  ) => void;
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
  if (!menu) {
    return { slot: null, repoRoot: null, repoAliases: {}, canStart: false };
  }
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
  const slot = candidates.find((s) => s.agent_id === menu.agentId) ?? null;
  const canStart = props.presetReady && Boolean(slice && !slice.orchestratorRunning);
  return { slot, repoRoot, repoAliases, canStart };
}

export function WorkspaceSidebar(props: WorkspaceSidebarProps) {
  const { layout, slots, aliases, onMenuOpenChange } = props;
  const { prefs, patchPrefs, toggleAgentExpanded } = layout;
  const [filterQuery, setFilterQuery] = useState("");
  const [menu, setMenu] = useState<(AgentContextMenuState & { readonly wsId: string }) | null>(
    null,
  );
  const draggingRef = useRef(false);

  const updateMenu = (next: (AgentContextMenuState & { readonly wsId: string }) | null): void => {
    setMenu(next);
    onMenuOpenChange?.(next !== null);
  };

  useEffect(() => {
    const onMove = (e: MouseEvent): void => {
      if (!draggingRef.current) return;
      if (e.buttons === 0) {
        draggingRef.current = false;
        return;
      }
      const maxWidth = Math.min(420, Math.max(240, window.innerWidth - 420));
      patchPrefs((prev) => ({ ...prev, sidebarWidth: clampNumber(e.clientX, 240, maxWidth) }));
    };
    const onUp = (): void => {
      draggingRef.current = false;
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    window.addEventListener("blur", onUp);
    return () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      window.removeEventListener("blur", onUp);
    };
  }, [patchPrefs]);

  if (props.forceCollapsed || !prefs.sidebarOpen) return null;

  const menuCtx = resolveMenuContext(menu, props);

  return (
    <aside
      data-workspace-sidebar="true"
      style={{ width: `${prefs.sidebarWidth}px` }}
      className="relative flex h-full shrink-0 flex-col border-r border-[var(--border-hairline)] bg-[var(--bg-sidebar)]"
    >
      <div className="border-b border-[var(--border-hairline)] px-2.5 py-2">
        <input
          type="search"
          aria-label="筛选工作区或 Agent"
          placeholder="筛选工作区 / Agent..."
          value={filterQuery}
          onChange={(e) => setFilterQuery(e.target.value)}
          className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)]"
        />
      </div>

      <div className="max-h-72 overflow-y-auto">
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

      <hr
        aria-orientation="vertical"
        aria-label="调整左侧栏宽度"
        onMouseDown={() => {
          draggingRef.current = true;
        }}
        className="absolute top-0 right-0 m-0 h-full w-1 cursor-col-resize border-0 hover:bg-[var(--state-running)]/50"
      />

      <AgentContextMenu
        menu={menu}
        slot={menuCtx.slot}
        displayName={
          menuCtx.slot ? resolveAgentDisplayName(menuCtx.slot.agent_id, menuCtx.repoAliases) : ""
        }
        hasAlias={Boolean(menuCtx.slot && menuCtx.repoAliases[menuCtx.slot.agent_id])}
        canStart={menuCtx.canStart}
        onClose={() => updateMenu(null)}
        onFocus={(agentId) => {
          if (menu) props.onFocusAgent(menu.wsId, agentId);
        }}
        onRename={(agentId) => {
          if (menu) props.onStartRename(menu.wsId, agentId);
        }}
        onResetAlias={(agentId) => props.onResetAlias(agentId, menuCtx.repoRoot)}
        onBrowseFiles={(slot) => {
          if (menu) props.onBrowseFiles(menu.wsId, slot);
        }}
        onInspectDiff={(slot) => {
          if (menu) props.onInspectDiff(menu.wsId, slot);
        }}
        onStart={(agentId) => {
          if (menu) props.onStartAgent(menu.wsId, agentId);
        }}
        onKill={(agentId) => {
          if (menu) props.onKillAgent(menu.wsId, agentId);
        }}
      />
    </aside>
  );
}
