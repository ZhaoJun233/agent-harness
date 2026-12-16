import type { LayoutPreferencesHandle } from "../hooks/useLayoutPreferences";
import type { LockbayStateResult } from "../hooks/useLockbayState";
import { secondaryPages } from "../hooks/useSecondaryRoute";
import type { ThemePreferenceState } from "../hooks/useThemePreference";
import type { useWorkbenchControllers } from "../hooks/useWorkbenchControllers";
import { repoDisplayName } from "../types/workspaces";
import { AppearanceMenu } from "./AppearanceMenu";
import { AppRail } from "./AppRail";
import { LockbayIcon } from "./LockbayIcon";
import { SettingsPage } from "./SettingsPage";
import { SkillsMcpPage } from "./SkillsMcpPage";
import { StageModeSwitch } from "./StageModeSwitch";
import { UsageBudgetsPage } from "./UsageBudgetsPage";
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
  return (
    <div className="settings-page" data-secondary-page={route.page} inert={inert}>
      <header className="flex h-9 shrink-0 items-center justify-between gap-3 border-b border-[var(--border-hairline)] px-2.5 text-xs">
        <div className="flex min-w-0 items-center gap-2">
          <LockbayIcon size={22} resolvedTheme={theme.resolvedTheme} />
          {ctrl.workspaceSummaries.length ? (
            <select
              aria-label="切换当前工作区"
              className="min-w-0 max-w-52 truncate bg-[var(--bg-sidebar)]"
              value={workspaceId ?? ""}
              onChange={(e) => onWorkspace(e.target.value)}
            >
              {!workspaceId && (
                <option value="" disabled>
                  选择工作区
                </option>
              )}
              {ctrl.workspaceSummaries.map((ws) => (
                <option key={ws.workspace_id} value={ws.workspace_id}>
                  {repoDisplayName(ws.repo_root)} {ws.branch}
                </option>
              ))}
            </select>
          ) : (
            <button type="button" onClick={onPickWorkspace}>
              打开工作区
            </button>
          )}
          <span>/</span>
          <span className="truncate">{label}</span>
        </div>
        <div className="hidden md:flex">
          <StageModeSwitch onChange={route.selectStageMode} />
        </div>
        <div className="flex shrink-0 items-center gap-3">
          {route.pending && (
            <button type="button" className="warning" onClick={route.focusApproval}>
              待审批 / 提问 <kbd>Alt+A</kbd>
            </button>
          )}
          <button type="button" onClick={route.back}>
            ← 返回工作台 <kbd>Esc</kbd>
          </button>
          <AppearanceMenu theme={theme} />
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
