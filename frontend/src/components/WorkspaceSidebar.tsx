import { useEffect, useRef, useState } from "react";
import { resolveAgentDisplayName } from "../hooks/useAgentAliases";
import { clampNumber, type LayoutPreferencesHandle } from "../hooks/useLayoutPreferences";
import type { AgentSlotState, TaskSpec, WorkspaceInfo } from "../types/protocol";
import { AgentContextMenu, type AgentContextMenuState } from "./AgentContextMenu";
import { TaskBoard } from "./TaskBoard";
import { WorkspaceTree } from "./WorkspaceTree";

export interface WorkspaceSidebarProps {
  readonly layout: LayoutPreferencesHandle;
  readonly workspace: WorkspaceInfo | null;
  readonly slots: readonly AgentSlotState[];
  readonly tasks: readonly TaskSpec[];
  readonly aliases: Readonly<Record<string, string>>;
  readonly focusedAgentId: string;
  readonly renamingAgentId: string | null;
  readonly busyKeys: ReadonlySet<string>;
  readonly canStart: boolean;
  readonly switchDisabled: boolean;
  readonly onFocusAgent: (agentId: string) => void;
  readonly onStartRename: (agentId: string) => void;
  readonly onCommitRename: (agentId: string, nextName: string) => void;
  readonly onCancelRename: () => void;
  readonly onResetAlias: (agentId: string) => void;
  readonly onBrowseFiles: (slot: AgentSlotState) => void;
  readonly onInspectDiff: (slot: AgentSlotState) => void;
  readonly onStartAgent: (agentId: string) => void;
  readonly onKillAgent: (agentId: string) => void;
  readonly onSwitchWorkspace: (repoRoot: string) => void;
  readonly onNewTask: () => void;
  readonly onDeleteTask: (taskId: string) => void;
  readonly onRetryTask: (task: TaskSpec) => void;
  readonly onInspectTask: (task: TaskSpec) => void;
  readonly onMenuOpenChange?: (open: boolean) => void;
}

export function WorkspaceSidebar(props: WorkspaceSidebarProps) {
  const { layout, slots, aliases, onMenuOpenChange } = props;
  const { prefs, patchPrefs, toggleAgentExpanded } = layout;
  const [filterQuery, setFilterQuery] = useState("");
  const [menu, setMenu] = useState<AgentContextMenuState | null>(null);
  const draggingRef = useRef(false);

  const updateMenu = (next: AgentContextMenuState | null): void => {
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

  if (!prefs.sidebarOpen) return null;

  const menuSlot = menu ? (slots.find((s) => s.agent_id === menu.agentId) ?? null) : null;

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

      <div className="max-h-64 overflow-y-auto">
        <WorkspaceTree
          workspace={props.workspace}
          slots={slots}
          tasks={props.tasks}
          aliases={aliases}
          filterQuery={filterQuery}
          expandedActiveTree={prefs.expandedWorkspaceTree}
          expandedRecent={prefs.expandedRecentWorkspaces}
          expandedAgentIds={prefs.expandedAgentIds}
          focusedAgentId={props.focusedAgentId}
          renamingAgentId={props.renamingAgentId}
          busyKeys={props.busyKeys}
          canStart={props.canStart}
          switchDisabled={props.switchDisabled}
          onToggleActiveTree={() =>
            patchPrefs((prev) => ({
              ...prev,
              expandedWorkspaceTree: !prev.expandedWorkspaceTree,
            }))
          }
          onToggleRecent={() =>
            patchPrefs((prev) => ({
              ...prev,
              expandedRecentWorkspaces: !prev.expandedRecentWorkspaces,
            }))
          }
          onToggleAgentExpand={toggleAgentExpanded}
          onFocusAgent={props.onFocusAgent}
          onStartRename={props.onStartRename}
          onCommitRename={props.onCommitRename}
          onCancelRename={props.onCancelRename}
          onOpenMenu={(agentId, x, y) => updateMenu({ agentId, x, y })}
          onBrowseFiles={props.onBrowseFiles}
          onInspectDiff={props.onInspectDiff}
          onStartAgent={props.onStartAgent}
          onKillAgent={props.onKillAgent}
          onSwitchWorkspace={props.onSwitchWorkspace}
        />
      </div>

      <TaskBoard
        tasks={props.tasks}
        busyKeys={props.busyKeys}
        expanded={prefs.expandedTaskBoard}
        agentAliases={aliases}
        focusedAgentId={props.focusedAgentId}
        onToggleExpand={() =>
          patchPrefs((prev) => ({ ...prev, expandedTaskBoard: !prev.expandedTaskBoard }))
        }
        onFocusAgent={props.onFocusAgent}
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
        slot={menuSlot}
        displayName={menuSlot ? resolveAgentDisplayName(menuSlot.agent_id, aliases) : ""}
        hasAlias={Boolean(menuSlot && aliases[menuSlot.agent_id])}
        canStart={props.canStart}
        onClose={() => updateMenu(null)}
        onFocus={props.onFocusAgent}
        onRename={props.onStartRename}
        onResetAlias={props.onResetAlias}
        onBrowseFiles={props.onBrowseFiles}
        onInspectDiff={props.onInspectDiff}
        onStart={props.onStartAgent}
        onKill={props.onKillAgent}
      />
    </aside>
  );
}
