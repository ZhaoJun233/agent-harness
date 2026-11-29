import type { InspectorTab } from "../hooks/useLayoutPreferences";
import { StatusDot } from "./StatusDot";

export interface InspectorTabBarProps {
  readonly activeTab: InspectorTab;
  readonly diffFileCount: number;
  readonly hasWorktree: boolean;
  readonly hasTask: boolean;
  readonly hasLogWarning: boolean;
  readonly onChangeTab: (tab: InspectorTab) => void;
}

export function InspectorTabBar(props: InspectorTabBarProps) {
  const { activeTab, diffFileCount, hasWorktree, hasTask, hasLogWarning, onChangeTab } = props;
  const tabs: readonly {
    readonly id: InspectorTab;
    readonly label: string;
    readonly disabled: boolean;
  }[] = [
    { id: "files", label: "代码编辑", disabled: false },
    {
      id: "diff",
      label: `变更 Diff (${diffFileCount})`,
      disabled: !hasWorktree && activeTab !== "diff",
    },
    { id: "log", label: "运行日志", disabled: !hasTask && activeTab !== "log" },
    { id: "preview", label: "页面预览", disabled: false },
  ];

  return (
    <div className="flex flex-wrap items-center gap-1 border-b border-[var(--border-hairline)] bg-[var(--bg-chrome)] px-3 py-1.5 text-xs">
      {tabs.map((tab) => (
        <button
          key={tab.id}
          type="button"
          disabled={tab.disabled}
          onClick={() => onChangeTab(tab.id)}
          className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-2xs font-medium transition ${
            activeTab === tab.id
              ? "bg-[var(--bg-elevated)] text-[var(--text-primary)]"
              : "text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
          } disabled:cursor-not-allowed disabled:opacity-45`}
        >
          <span>{tab.label}</span>
          {tab.id === "log" && hasLogWarning && (
            <StatusDot tone="warning" sizeClass="h-1.5 w-1.5" label="日志含警告" />
          )}
        </button>
      ))}
    </div>
  );
}
