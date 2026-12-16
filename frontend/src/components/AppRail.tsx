import { type SecondaryRoute, secondaryPages } from "../hooks/useSecondaryRoute";
import type { StageMode } from "../types/agentOs";
import {
  MoonIcon,
  PanelIcon,
  SettingsIcon,
  SplitHorizontalIcon,
  SunIcon,
  TerminalIcon,
} from "./Icons";

export interface AppRailProps {
  readonly open: boolean;
  readonly stageMode?: StageMode;
  readonly page?: SecondaryRoute;
  readonly onToggleSettings?: () => void;
  readonly onNavigate?: (page: SecondaryRoute) => void;
  readonly sidebarOpen: boolean;
  readonly rightPanelOpen: boolean;
  readonly resolvedTheme: "dark" | "light";
  readonly onSelectStageMode: (mode: StageMode) => void;
  readonly onToggleSidebar: () => void;
  readonly onToggleRightPanel: () => void;
  readonly onCycleTheme: () => void;
  readonly onToggleRail: () => void;
}

const railPaths = {
  "skills-mcp": "M12 2 2 7l10 5 10-5Z M2 12l10 5 10-5M2 17l10 5 10-5",
  "usage-budgets": "M5 20v-6m7 6V4m7 16V9",
  "worktrees-audit": "M12 2 3 6v6c0 5 9 10 9 10s9-5 9-10V6ZM8 12l3 3 5-6",
};

function ChatBubbleIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      className="h-4 w-4 shrink-0"
      aria-hidden="true"
    >
      <path d="M21 12a8.5 8.5 0 0 1-12.1 7.7L3 21l1.3-5.9A8.5 8.5 0 1 1 21 12Z" />
    </svg>
  );
}

function RailButton(props: {
  readonly label: string;
  readonly active?: boolean;
  readonly onClick: () => void;
  readonly children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      title={props.label}
      aria-label={props.label}
      aria-pressed={props.active}
      onClick={props.onClick}
      className={`ui-transition flex h-7 w-7 items-center justify-center rounded-md ${
        props.active
          ? "bg-[var(--bg-elevated)] text-[var(--text-primary)]"
          : "text-[var(--text-muted)] hover:bg-[var(--bg-elevated)]/70 hover:text-[var(--text-primary)]"
      }`}
    >
      {props.children}
    </button>
  );
}

export function AppRail(props: AppRailProps) {
  if (!props.open) {
    return (
      <div
        data-rail-edge-trigger="true"
        className="group absolute top-0 bottom-0 left-0 z-30 flex w-2 items-center"
      >
        <button
          type="button"
          title="展开导航轨"
          aria-label="展开导航轨"
          onClick={props.onToggleRail}
          className="ui-transition -ml-1 flex h-12 w-5 items-center justify-center rounded-r-md border border-l-0 border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-xs text-[var(--text-secondary)] opacity-0 shadow-md group-hover:ml-0 group-hover:opacity-100 focus:ml-0 focus:opacity-100"
        >
          »
        </button>
      </div>
    );
  }

  return (
    <nav
      aria-label="主导航轨"
      data-app-rail="true"
      className="flex h-full w-10 shrink-0 flex-col items-center justify-between border-r border-[var(--border-hairline)] bg-[var(--bg-sidebar)] py-2"
    >
      <div className="flex flex-col items-center gap-1.5">
        <RailButton
          label="对话视图 (Alt+1)"
          active={props.stageMode === "chat"}
          onClick={() => props.onSelectStageMode("chat")}
        >
          <ChatBubbleIcon />
        </RailButton>

        <RailButton
          label="终端视图 (Alt+2)"
          active={props.stageMode === "cli"}
          onClick={() => props.onSelectStageMode("cli")}
        >
          <TerminalIcon className="h-4 w-4" />
        </RailButton>

        <RailButton
          label="分屏视图 (Alt+3)"
          active={props.stageMode === "split"}
          onClick={() => props.onSelectStageMode("split")}
        >
          <SplitHorizontalIcon className="h-4 w-4" />
        </RailButton>

        {props.stageMode && (
          <>
            <RailButton
              label="切换侧栏 (Ctrl+B)"
              active={props.sidebarOpen}
              onClick={props.onToggleSidebar}
            >
              <PanelIcon className="h-3.5 w-3.5" />
            </RailButton>

            <RailButton
              label="右侧检视器 (Ctrl+])"
              active={props.rightPanelOpen}
              onClick={props.onToggleRightPanel}
            >
              <PanelIcon className="h-3.5 w-3.5 rotate-180" />
            </RailButton>
          </>
        )}
        {props.onNavigate && (
          <>
            <span className="my-1 h-px w-5 bg-[var(--border-hairline)]" />
            {secondaryPages.map(({ id, label }) => (
              <button
                key={id}
                type="button"
                data-route={id}
                aria-label={label}
                title={label}
                aria-current={props.page === id ? "page" : undefined}
                onClick={() => props.onNavigate?.(id)}
                className="ui-transition relative flex size-7 items-center justify-center rounded-md text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] aria-[current=page]:bg-[var(--bg-elevated)] aria-[current=page]:text-[var(--text-primary)] aria-[current=page]:before:absolute aria-[current=page]:before:-left-1.5 aria-[current=page]:before:h-4 aria-[current=page]:before:w-0.5 aria-[current=page]:before:bg-current"
              >
                <svg
                  viewBox="0 0 24 24"
                  width="16"
                  height="16"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.75"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <path d={railPaths[id]} />
                </svg>
              </button>
            ))}
          </>
        )}
      </div>

      <div className="flex flex-col items-center gap-1">
        <RailButton label="切换深浅主题 (Ctrl+Shift+L)" onClick={props.onCycleTheme}>
          {props.resolvedTheme === "light" ? (
            <SunIcon className="h-3.5 w-3.5" />
          ) : (
            <MoonIcon className="h-3.5 w-3.5" />
          )}
        </RailButton>

        {props.onToggleSettings && (
          <button
            type="button"
            data-route="settings"
            title="设置 (Ctrl+,)"
            aria-label="设置"
            aria-current={props.page === "settings" ? "page" : undefined}
            onClick={props.onToggleSettings}
            className="ui-transition relative flex size-7 items-center justify-center rounded-md text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] aria-[current=page]:bg-[var(--bg-elevated)] aria-[current=page]:text-[var(--text-primary)] aria-[current=page]:before:absolute aria-[current=page]:before:-left-1.5 aria-[current=page]:before:h-4 aria-[current=page]:before:w-0.5 aria-[current=page]:before:bg-current"
          >
            <SettingsIcon className="size-4" />
          </button>
        )}
        <button
          type="button"
          title="收起导航轨"
          aria-label="收起导航轨"
          data-collapse-rail="true"
          onClick={props.onToggleRail}
          className="ui-transition flex h-7 w-7 items-center justify-center rounded-md text-xs text-[var(--text-muted)] hover:bg-[var(--bg-elevated)]/70 hover:text-[var(--text-primary)]"
        >
          «
        </button>
      </div>
    </nav>
  );
}
