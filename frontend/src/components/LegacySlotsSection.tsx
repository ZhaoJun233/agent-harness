import { useRef } from "react";
import {
  SIDEBAR_TREE_DEFAULT_RATIO,
  SIDEBAR_TREE_MAX_RATIO,
  SIDEBAR_TREE_MIN_RATIO,
} from "../hooks/layoutPrefsSchema";
import type { LayoutPreferencesHandle } from "../hooks/useLayoutPreferences";
import { useSplitResize } from "../hooks/useSplitResize";
import type { AgentSlotState, CliPresetId, TaskSpec } from "../types/protocol";
import type { WorkspaceSlice } from "../types/workspaces";
import { ChevronIcon } from "./Icons";
import { SplitSash } from "./SplitSash";
import { TaskBoard } from "./TaskBoard";
import { WorkspaceTree } from "./WorkspaceTree";

export { CompactWorkspaceHeaderList } from "./CompactWorkspaceList";

export interface LegacySlotsSectionProps {
  readonly layout: LayoutPreferencesHandle;
  readonly workspaceOrder: readonly string[];
  readonly workspacesById: Readonly<Record<string, WorkspaceSlice>>;
  readonly activeWorkspaceId: string | null;
  readonly recentWorkspaces: readonly string[];
  readonly defaultPreset: CliPresetId;
  readonly slots: readonly AgentSlotState[];
  readonly tasks: readonly TaskSpec[];
  readonly aliases: Readonly<Record<string, string>>;
  readonly aliasesByRepo: Readonly<Record<string, Readonly<Record<string, string>>>>;
  readonly filterQuery: string;
  readonly focusedAgentId: string;
  readonly renamingAgentId: string | null;
  readonly busyKeys: ReadonlySet<string>;
  readonly presetReady: boolean;
  readonly openingWorkspace: boolean;
  readonly collapsible: boolean;
  readonly expanded: boolean;
  readonly onToggleExpanded: () => void;
  readonly onFocusWorkspace: (workspaceId: string) => void;
  readonly onCloseWorkspace: (workspaceId: string) => void;
  readonly onOpenWorkspace: (repoRoot: string) => void;
  readonly onOpenPicker: () => void;
  readonly onFocusAgent: (workspaceId: string, agentId: string) => void;
  readonly onStartRename: (workspaceId: string, agentId: string) => void;
  readonly onCommitRename: (id: string, name: string, targetRepoRoot?: string | null) => void;
  readonly onCancelRename: () => void;
  readonly onOpenMenu: (wsId: string, agentId: string, x: number, y: number) => void;
  readonly onBrowseFiles: (workspaceId: string, slot: AgentSlotState) => void;
  readonly onInspectDiff: (workspaceId: string, slot: AgentSlotState) => void;
  readonly onStartAgent: (workspaceId: string, agentId: string) => void;
  readonly onKillAgent: (workspaceId: string, agentId: string) => void;
  readonly onNewTask: () => void;
  readonly onDeleteTask: (taskId: string) => void;
  readonly onRetryTask: (task: TaskSpec) => void;
  readonly onInspectTask: (task: TaskSpec) => void;
}

export function LegacySlotsSection(props: LegacySlotsSectionProps) {
  const { layout, slots, aliases, collapsible, expanded } = props;
  const { prefs, patchPrefs, toggleAgentExpanded } = layout;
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

  const effectiveRatio = treeResize.liveValue ?? prefs.sidebarTreeRatio;
  const treePct = `${Math.round(effectiveRatio * 100)}%`;

  return (
    <section
      data-legacy-slots-section="true"
      data-expanded={expanded ? "true" : "false"}
      className={
        expanded ? "flex min-h-0 flex-1 flex-col overflow-hidden" : "flex shrink-0 flex-col"
      }
    >
      {collapsible && (
        <button
          type="button"
          data-legacy-slots-toggle="true"
          aria-expanded={expanded}
          onClick={props.onToggleExpanded}
          className="ui-transition mx-2 my-1 flex shrink-0 items-center justify-between rounded-lg bg-[var(--bg-chrome)]/80 px-2.5 py-1.5 text-left text-2xs font-medium text-[var(--text-muted)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
        >
          <span className="flex items-center gap-1.5">
            <ChevronIcon
              className={`h-3 w-3 transition-transform ${expanded ? "rotate-90" : ""}`}
            />
            <span>旧版静态槽位与任务队列</span>
          </span>
          <span className="font-mono text-3xs tabular-nums">
            {slots.length} / {props.tasks.length}
          </span>
        </button>
      )}

      {expanded && (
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
              filterQuery={props.filterQuery}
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
              onOpenMenu={props.onOpenMenu}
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
      )}
    </section>
  );
}
