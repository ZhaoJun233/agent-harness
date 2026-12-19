import type { LayoutPreferencesHandle } from "../hooks/useLayoutPreferences";
import type { LockbayStateResult } from "../hooks/useLockbayState";
import { secondaryPages } from "../hooks/useSecondaryRoute";
import type { ThemePreferenceState } from "../hooks/useThemePreference";
import type { useWorkbenchControllers } from "../hooks/useWorkbenchControllers";
import { repoDisplayName } from "../types/workspaces";
import { AppearanceMenu } from "./AppearanceMenu";
import { AppRail } from "./AppRail";
import { BorderlessSelect } from "./BorderlessSelect";
import { LockbayIcon } from "./LockbayIcon";
import { SettingsPage } from "./SettingsPage";
import { SkillsMcpPage } from "./SkillsMcpPage";
import { StageModeSwitch } from "./StageModeSwitch";
import { UsageBudgetsPage } from "./UsageBudgetsPage";
import { WindowControls } from "./WindowControls";
import { WorktreesAuditPage } from "./WorktreesAuditPage";
import "./settings.css";
import "./secondary.css";

export interface SecondaryShellProps {
  readonly ctrl: ReturnType<typeof useWorkbenchControllers>;
  readonly state: LockbayStateResult;
  readonly theme: ThemePreferenceState;
  readonly layout: LayoutPreferencesHandle;
  readonly inert: boolean;
  readonly onWorkspace: (id: string) => void;
  readonly onPickWorkspace: () => void;
}

export function SecondaryShell(props: SecondaryShellProps) {
  const { ctrl, state, theme, inert, onWorkspace, onPickWorkspace } = props;
  const { route } = ctrl;
  const workspace = state.workspace ? repoDisplayName(state.workspace.repo_root) : "未打开工作区";
  const workspaceId = state.activeWorkspaceId;
  const context = { baseUrl: state.apiBaseUrl, workspaceId, onPickWorkspace };
  const label = secondaryPages.find((item) => item.id === route.page)?.label ?? "设置";
  const workspaceOptions = ctrl.workspaceSummaries.map((ws) => ({
    value: ws.workspace_id,
    label: `${repoDisplayName(ws.repo_root)} ${ws.branch}`,
  }));
  return (
    <div className="settings-page" data-secondary-page={route.page} inert={inert}>
      <header
        data-tauri-drag-region=""
        className="flex h-10 shrink-0 items-center justify-between gap-3 bg-[var(--bg-chrome)] px-2.5 text-xs select-none"
      >
        <div className="flex min-w-0 items-center gap-2">
          <LockbayIcon size={22} resolvedTheme={theme.resolvedTheme} />
          {ctrl.workspaceSummaries.length ? (
            <BorderlessSelect
              ariaLabel="切换当前工作区"
              value={workspaceId ?? ""}
              placeholder="选择工作区"
              options={workspaceOptions}
              onChange={(next) => {
                if (next) onWorkspace(next);
              }}
              className="max-w-52 bg-[var(--bg-sidebar)] px-2.5 py-1 text-xs text-[var(--text-primary)] hover:bg-[var(--bg-elevated)]"
            />
          ) : (
            <button
              type="button"
              onClick={onPickWorkspace}
              className="ui-transition rounded-lg bg-[var(--bg-sidebar)] px-2.5 py-1 text-xs text-[var(--text-primary)] hover:bg-[var(--bg-elevated)]"
            >
              打开工作区
            </button>
          )}
          <span className="text-[var(--text-muted)]">/</span>
          <span className="truncate font-medium text-[var(--text-primary)]">{label}</span>
        </div>
        <div data-tauri-drag-region="" className="hidden md:flex">
          <StageModeSwitch onChange={route.selectStageMode} />
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {route.pending && (
            <button
              type="button"
              className="warning ui-transition rounded-lg px-2 py-1 hover:bg-[var(--bg-elevated)]"
              onClick={route.focusApproval}
            >
              待审批 / 提问 <kbd>Alt+A</kbd>
            </button>
          )}
          <button
            type="button"
            className="ui-transition rounded-lg px-2 py-1 text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
            onClick={route.back}
          >
            ← 返回工作台 <kbd>Esc</kbd>
          </button>
          <AppearanceMenu theme={theme} />
          <WindowControls />
        </div>
      </header>
      <div className="relative flex min-h-0 flex-1 pb-1.5 pr-1.5">
        <AppRail
          open={ctrl.railOpen}
          page={route.page}
          sidebarOpen={false}
          rightPanelOpen={false}
          onToggleSettings={route.toggleSettings}
          onNavigate={route.go}
          onSelectStageMode={route.selectStageMode}
          onToggleRail={ctrl.toggleRail}
          resolvedTheme={theme.resolvedTheme}
          onCycleTheme={theme.cycleTheme}
          onToggleSidebar={ctrl.toggleSidebar}
          onToggleRightPanel={ctrl.toggleRightPanel}
        />
        {route.page === "settings" && <SettingsPage {...props} workspace={workspace} />}
        {route.page === "skills-mcp" && (
          <SkillsMcpPage key={workspaceId} {...context} skills={ctrl.goalSession.skills} />
        )}
        {route.page === "usage-budgets" && <UsageBudgetsPage key={workspaceId} {...context} />}
        {route.page === "worktrees-audit" && <WorktreesAuditPage key={workspaceId} {...context} />}
      </div>
    </div>
  );
}
