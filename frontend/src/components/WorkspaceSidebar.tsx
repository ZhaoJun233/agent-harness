import { useState } from "react";
import { resolveSidebarMenuContext } from "../hooks/sidebarMenuContext";
import { resolveAgentDisplayName } from "../hooks/useAgentAliases";
import type { LayoutPreferencesHandle } from "../hooks/useLayoutPreferences";
import type { AgentSlotState, CliPresetId, TaskSpec } from "../types/protocol";
import type { WorkspaceSlice } from "../types/workspaces";
import { AgentContextMenu, type AgentContextMenuState } from "./AgentContextMenu";
import { GoalSidebarSection, type GoalSidebarSectionProps } from "./GoalSidebarSection";
import { CompactWorkspaceHeaderList, LegacySlotsSection } from "./LegacySlotsSection";

type GoalSidebarNav = Omit<GoalSidebarSectionProps, "filterQuery">;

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
  readonly goalNav?: GoalSidebarNav;
  readonly onCollapseSidebar?: () => void;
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

type ScopedMenu = AgentContextMenuState & { readonly wsId: string };

export function WorkspaceSidebar(props: WorkspaceSidebarProps) {
  const { layout, slots, aliases, onMenuOpenChange } = props;
  const { prefs, patchPrefs } = layout;
  const [filterQuery, setFilterQuery] = useState("");
  const [menu, setMenu] = useState<ScopedMenu | null>(null);

  const updateMenu = (next: ScopedMenu | null): void => {
    setMenu(next);
    onMenuOpenChange?.(next !== null);
  };

  if (props.forceCollapsed || !prefs.sidebarOpen) return null;

  const menuCtx = resolveSidebarMenuContext({
    menu,
    workspacesById: props.workspacesById,
    aliasesByRepo: props.aliasesByRepo,
    activeWorkspaceId: props.activeWorkspaceId,
    slots: props.slots,
    defaultPreset: props.defaultPreset,
    presetReady: props.presetReady,
  });

  const collapsible = props.goalNav !== undefined;
  const legacyExpanded = !collapsible ? true : prefs.expandedLegacySlots;

  const handleToggleLegacy = (): void => {
    patchPrefs((prev) => ({ ...prev, expandedLegacySlots: !legacyExpanded }));
  };

  return (
    <aside
      data-workspace-sidebar="true"
      style={{ width: `${props.width ?? prefs.sidebarWidth}px` }}
      className={`relative flex h-full shrink-0 flex-col bg-[var(--bg-sidebar)] ${
        props.hasExternalSash ? "" : "border-r border-[var(--border-hairline)]"
      }`}
    >
      <div className="flex shrink-0 items-center gap-1.5 px-2.5 py-2">
        <input
          type="search"
          aria-label="筛选工作区或 Agent"
          placeholder="筛选会话 / 工作区..."
          value={filterQuery}
          onChange={(e) => setFilterQuery(e.target.value)}
          className="min-w-0 flex-1 rounded-lg bg-[var(--bg-elevated)]/65 px-2.5 py-1 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:bg-[var(--bg-canvas)] focus:outline-none"
        />
        {props.onCollapseSidebar && (
          <button
            type="button"
            title="收起左侧栏 (Ctrl+B)"
            aria-label="收起左侧栏"
            data-collapse-sidebar="true"
            onClick={props.onCollapseSidebar}
            className="ui-transition flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-xs text-[var(--text-muted)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
          >
            «
          </button>
        )}
      </div>

      {collapsible && !legacyExpanded && (
        <CompactWorkspaceHeaderList
          workspaceOrder={props.workspaceOrder}
          workspacesById={props.workspacesById}
          activeWorkspaceId={props.activeWorkspaceId}
          filterQuery={filterQuery}
          openingWorkspace={props.openingWorkspace}
          onFocusWorkspace={props.onFocusWorkspace}
          onCloseWorkspace={props.onCloseWorkspace}
          onOpenPicker={props.onOpenPicker}
        />
      )}

      {props.goalNav && <GoalSidebarSection {...props.goalNav} filterQuery={filterQuery} />}

      <LegacySlotsSection
        layout={layout}
        workspaceOrder={props.workspaceOrder}
        workspacesById={props.workspacesById}
        activeWorkspaceId={props.activeWorkspaceId}
        recentWorkspaces={props.recentWorkspaces}
        defaultPreset={props.defaultPreset}
        slots={slots}
        tasks={props.tasks}
        aliases={aliases}
        aliasesByRepo={props.aliasesByRepo}
        filterQuery={filterQuery}
        focusedAgentId={props.focusedAgentId}
        renamingAgentId={props.renamingAgentId}
        busyKeys={props.busyKeys}
        presetReady={props.presetReady}
        openingWorkspace={props.openingWorkspace}
        collapsible={collapsible}
        expanded={legacyExpanded}
        onToggleExpanded={handleToggleLegacy}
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
        onNewTask={props.onNewTask}
        onDeleteTask={props.onDeleteTask}
        onRetryTask={props.onRetryTask}
        onInspectTask={props.onInspectTask}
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
