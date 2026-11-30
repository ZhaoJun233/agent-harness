import type { ThemePreferenceState } from "../hooks/useThemePreference";
import type {
  CliPresetId,
  CliPresetStatus,
  WorkspaceInfo,
  WsConnectionState,
} from "../types/protocol";
import type { StatusTone } from "../types/statusMeta";
import type { BackgroundApprovalSummary, WorkspaceSummary } from "../types/workspaces";
import { BackgroundApprovalBanner } from "./BackgroundApprovalBanner";
import { MonitorIcon, MoonIcon, PanelIcon, SunIcon, TerminalIcon } from "./Icons";
import { RunControlGroup } from "./RunControlGroup";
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
  readonly rightPanelOpen: boolean;
  readonly theme: ThemePreferenceState;
  readonly onToggleSidebar: () => void;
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

  return (
    <div className="shrink-0 border-b border-[var(--border-hairline)] bg-[var(--bg-chrome)]">
      <header className="flex flex-nowrap items-center justify-between gap-2 overflow-visible px-2.5 py-2">
        <div className="flex min-w-0 shrink-0 items-center gap-1.5">
          <button
            type="button"
            aria-label="切换左侧栏 (Ctrl+B)"
            title="切换左侧栏 (Ctrl+B)"
            onClick={props.onToggleSidebar}
            className={`rounded-lg border p-1.5 transition ${
              props.sidebarOpen
                ? "border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-primary)]"
                : "border-transparent text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)]"
            }`}
          >
            <PanelIcon className="h-3.5 w-3.5" />
          </button>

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

        <div className="flex shrink-0 items-center gap-1.5">
          <fieldset
            aria-label="主题切换"
            className="m-0 flex items-center rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-canvas)] p-0.5"
          >
            {(
              [
                { id: "dark", label: "深色", icon: <MoonIcon className="h-3 w-3" /> },
                { id: "light", label: "浅色", icon: <SunIcon className="h-3 w-3" /> },
                { id: "system", label: "系统", icon: <MonitorIcon className="h-3 w-3" /> },
              ] as const
            ).map((item) => (
              <button
                key={item.id}
                type="button"
                title={`主题：${item.label} (Ctrl+Shift+L)`}
                aria-label={`切换至${item.label}主题`}
                onClick={() => theme.setThemeMode(item.id)}
                className={`rounded-md p-1 transition ${
                  theme.themeMode === item.id
                    ? "bg-[var(--bg-elevated)] text-[var(--text-primary)]"
                    : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                }`}
              >
                {item.icon}
              </button>
            ))}
          </fieldset>

          <button
            type="button"
            aria-pressed={theme.terminalForceDark}
            title="终端画布始终保持深色背景"
            onClick={() => theme.setTerminalForceDark(!theme.terminalForceDark)}
            className={`inline-flex items-center gap-1 rounded-lg border px-2 py-1 text-2xs transition ${
              theme.terminalForceDark
                ? "border-[var(--border-subtle)] bg-[var(--bg-elevated)] font-medium text-[var(--text-primary)]"
                : "border-[var(--border-hairline)] text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)]"
            }`}
          >
            <TerminalIcon className="h-3 w-3" />
            暗底
          </button>

          <button
            type="button"
            aria-label="切换右侧检视面板 (Ctrl+J)"
            title="切换右侧检视面板 (Ctrl+J)"
            onClick={props.onToggleRightPanel}
            className={`rounded-lg border p-1.5 transition ${
              props.rightPanelOpen
                ? "border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-primary)]"
                : "border-transparent text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)]"
            }`}
          >
            <PanelIcon className="h-3.5 w-3.5 rotate-180" />
          </button>

          <div
            title={`事件通道：${wsBadge.label}`}
            className="flex items-center gap-1.5 pl-1 text-2xs text-[var(--text-secondary)]"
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
