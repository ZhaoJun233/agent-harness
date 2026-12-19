import type { ThemePreferenceState } from "../hooks/useThemePreference";
import type { StageMode } from "../types/agentOs";
import type {
  CliPresetId,
  CliPresetStatus,
  WorkspaceInfo,
  WsConnectionState,
} from "../types/protocol";
import type { StatusTone } from "../types/statusMeta";
import type { BackgroundApprovalSummary, WorkspaceSummary } from "../types/workspaces";
import { AppearanceMenu } from "./AppearanceMenu";
import { BackgroundApprovalBanner } from "./BackgroundApprovalBanner";
import { PanelIcon, TerminalIcon } from "./Icons";
import { LockbayIcon } from "./LockbayIcon";
import { RunControlGroup } from "./RunControlGroup";
import { StageModeSwitch } from "./StageModeSwitch";
import { StatusDot } from "./StatusDot";
import { WorkspaceSwitcher } from "./WorkspaceSwitcher";

interface ToolbarProps {
  readonly workspace: WorkspaceInfo | null;
  readonly workspaces: readonly WorkspaceSummary[];
  readonly recentWorkspaces: readonly string[];
  readonly backgroundApprovals: readonly BackgroundApprovalSummary[];
  readonly presets: readonly CliPresetStatus[];
  readonly selectedPreset: CliPresetId;
  readonly selectedPresetAvailable: boolean;
  readonly customCmd: string;
  readonly paneCount: number;
  readonly minPaneCount: number;
  readonly activeSlotCount: number;
  readonly autoFix: boolean;
  readonly orchestratorRunning: boolean;
  readonly hasActiveWork: boolean;
  readonly wsStatus: WsConnectionState;
  readonly hasAnyBusy: boolean;
  readonly openingWorkspace: boolean;
  readonly stoppingOrchestrator: boolean;
  readonly sidebarOpen: boolean;
  readonly terminalOpen?: boolean;
  readonly rightPanelOpen: boolean;
  readonly stageMode?: StageMode;
  readonly legacySlotsExpanded?: boolean;
  readonly theme: ThemePreferenceState;
  readonly onSelectStageMode?: (mode: StageMode) => void;
  readonly onToggleLegacyControls?: () => void;
  readonly onResetLayout?: () => void;
  readonly onToggleSidebar: () => void;
  readonly onToggleTerminal?: () => void;
  readonly onToggleRightPanel: () => void;
  readonly onSelectPreset: (id: CliPresetId) => void;
  readonly onCustomCmdChange: (cmd: string) => void;
  readonly onPaneCountChange: (count: number) => void;
  readonly onAutoFixChange: (enabled: boolean) => void;
  readonly onFocusWorkspace: (workspaceId: string) => void;
  readonly onFocusApproval: (workspaceId: string) => void;
  readonly onOpenWorkspace: (repoRoot: string) => void;
  readonly onOpenPicker: () => void;
  readonly onStartAll: () => void;
  readonly onStopAll: () => void;
}

const WS_STATUS_MAP: Record<
  WsConnectionState,
  { readonly tone: StatusTone; readonly pulse: boolean; readonly label: string }
> = {
  open: { tone: "completed", pulse: false, label: "实时已连" },
  connecting: { tone: "running", pulse: true, label: "连接中" },
  reconnecting: { tone: "warning", pulse: true, label: "重连中" },
  closed: { tone: "danger", pulse: false, label: "已断开" },
};

export function Toolbar(props: ToolbarProps) {
  const wsBadge = WS_STATUS_MAP[props.wsStatus];
  const { theme } = props;
  const showRunControls =
    props.stageMode === undefined ||
    (props.stageMode !== "chat" && (props.legacySlotsExpanded ?? true));

  return (
    <div className="shrink-0 border-b border-[var(--border-hairline)] bg-[var(--bg-chrome)]">
      <header className="flex flex-nowrap items-center justify-between gap-2 overflow-visible px-2.5 py-1.5">
        <div className="flex min-w-0 shrink-0 items-center gap-2">
          <LockbayIcon size={22} resolvedTheme={theme.resolvedTheme} />
          <WorkspaceSwitcher
            workspace={props.workspace}
            workspaces={props.workspaces}
            recentWorkspaces={props.recentWorkspaces}
            disabled={props.openingWorkspace}
            onFocusWorkspace={props.onFocusWorkspace}
            onOpenWorkspace={props.onOpenWorkspace}
            onOpenPicker={props.onOpenPicker}
          />
        </div>

        <div className="flex min-w-0 flex-1 items-center justify-center gap-2.5">
          {props.stageMode && props.onSelectStageMode && (
            <StageModeSwitch mode={props.stageMode} onChange={props.onSelectStageMode} />
          )}
          {!showRunControls &&
            props.stageMode !== undefined &&
            props.stageMode !== "chat" &&
            props.onToggleLegacyControls && (
              <button
                type="button"
                data-legacy-run-controls-toggle="true"
                onClick={props.onToggleLegacyControls}
                className="ui-transition rounded-md border border-[var(--border-subtle)] px-2 py-0.5 text-2xs text-[var(--text-muted)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
              >
                旧版槽位控制
              </button>
            )}
          <div className={showRunControls ? "flex min-w-0 items-center" : "hidden"}>
            <RunControlGroup
              presets={props.presets}
              selectedPreset={props.selectedPreset}
              selectedPresetAvailable={props.selectedPresetAvailable}
              customCmd={props.customCmd}
              paneCount={props.paneCount}
              minPaneCount={props.minPaneCount}
              activeCount={props.activeSlotCount}
              autoFix={props.autoFix}
              orchestratorRunning={props.orchestratorRunning}
              hasActiveWork={props.hasActiveWork}
              hasAnyBusy={props.hasAnyBusy}
              isGitRepo={Boolean(props.workspace?.is_git_repo)}
              stoppingOrchestrator={props.stoppingOrchestrator}
              onSelectPreset={props.onSelectPreset}
              onCustomCmdChange={props.onCustomCmdChange}
              onPaneCountChange={props.onPaneCountChange}
              onAutoFixChange={props.onAutoFixChange}
              onStartAll={props.onStartAll}
              onStopAll={props.onStopAll}
            />
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <fieldset
            aria-label="主工作区面板开关"
            className="m-0 flex items-center gap-0.5 rounded-md bg-[var(--bg-canvas)]/75 p-0.5"
          >
            <button
              type="button"
              aria-label="切换左侧栏 (Ctrl+B)"
              title="切换左侧栏 (Ctrl+B)"
              aria-pressed={props.sidebarOpen}
              onClick={props.onToggleSidebar}
              className={`ui-transition rounded p-1 ${
                props.sidebarOpen
                  ? "bg-[var(--bg-elevated)] text-[var(--text-primary)]"
                  : "text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)]/60 hover:text-[var(--text-primary)]"
              }`}
            >
              <PanelIcon className="h-3.5 w-3.5" />
            </button>

            {props.onToggleTerminal && (
              <button
                type="button"
                aria-label="切换终端画布 (Ctrl+`)"
                title="切换终端画布 (Ctrl+`)"
                aria-pressed={props.terminalOpen ?? true}
                onClick={props.onToggleTerminal}
                className={`ui-transition rounded p-1 ${
                  (props.terminalOpen ?? true)
                    ? "bg-[var(--bg-elevated)] text-[var(--text-primary)]"
                    : "text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)]/60 hover:text-[var(--text-primary)]"
                }`}
              >
                <TerminalIcon className="h-3.5 w-3.5" />
              </button>
            )}

            <button
              type="button"
              aria-label="切换右侧检视面板 (Ctrl+J)"
              title="切换右侧检视面板 (Ctrl+J)"
              aria-pressed={props.rightPanelOpen}
              onClick={props.onToggleRightPanel}
              className={`ui-transition rounded p-1 ${
                props.rightPanelOpen
                  ? "bg-[var(--bg-elevated)] text-[var(--text-primary)]"
                  : "text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)]/60 hover:text-[var(--text-primary)]"
              }`}
            >
              <PanelIcon className="h-3.5 w-3.5 rotate-180" />
            </button>
          </fieldset>

          <span aria-hidden="true" className="h-4 w-px bg-[var(--border-hairline)]" />

          <AppearanceMenu theme={theme} onResetLayout={props.onResetLayout} />

          <span aria-hidden="true" className="h-4 w-px bg-[var(--border-hairline)]" />

          <div
            title={`事件通道：${wsBadge.label}`}
            className="flex items-center gap-1.5 pl-0.5 text-2xs text-[var(--text-secondary)]"
          >
            <StatusDot tone={wsBadge.tone} pulse={wsBadge.pulse} label={wsBadge.label} />
            <span className="hidden xl:inline">{wsBadge.label}</span>
          </div>
        </div>
      </header>

      <BackgroundApprovalBanner
        items={props.backgroundApprovals}
        onFocusWorkspace={props.onFocusApproval}
      />
    </div>
  );
}
