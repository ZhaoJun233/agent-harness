import { useEffect, useRef, useState } from "react";
import { getClosedInspectorTabs } from "../hooks/inspectorTabLayout";
import { ALL_INSPECTOR_TABS, type InspectorTab } from "../hooks/layoutPrefsSchema";
import { CloseIcon, PlusIcon } from "./Icons";
import { StatusDot } from "./StatusDot";

export interface InspectorTabBarProps {
  readonly openTabs?: readonly InspectorTab[];
  readonly activeTab: InspectorTab;
  readonly diffFileCount: number;
  readonly hasWorktree: boolean;
  readonly hasTask: boolean;
  readonly hasLogWarning: boolean;
  readonly onChangeTab: (tab: InspectorTab) => void;
  readonly onCloseTab?: (tab: InspectorTab) => void;
  readonly onOpenTab?: (tab: InspectorTab) => void;
}

const TAB_LABEL_PARTS: Readonly<
  Record<
    InspectorTab,
    { readonly short: string; readonly prefix?: string; readonly suffix?: string }
  >
> = {
  files: { short: "代码编辑", prefix: "代码", suffix: "编辑" },
  diff: { short: "变更 Diff", prefix: "变更 ", suffix: "Diff" },
  log: { short: "运行日志", prefix: "运行", suffix: "日志" },
  preview: { short: "页面预览", prefix: "页面", suffix: "预览" },
};

function InspectorTabLabel({
  tab,
  diffFileCount,
}: {
  readonly tab: InspectorTab;
  readonly diffFileCount: number;
}) {
  const parts = TAB_LABEL_PARTS[tab];
  if (tab === "diff") {
    return (
      <span>
        <span className="hidden @[440px]:inline">{parts.prefix}</span>
        <span>{`${parts.suffix ?? "Diff"} (${diffFileCount})`}</span>
      </span>
    );
  }
  return (
    <span>
      <span className="hidden @[440px]:inline">{parts.prefix}</span>
      <span>{parts.suffix}</span>
    </span>
  );
}

function InspectorAddMenu({
  closedTabs,
  onOpenTab,
}: {
  readonly closedTabs: readonly InspectorTab[];
  readonly onOpenTab: (tab: InspectorTab) => void;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent): void => {
      if (rootRef.current && e.target instanceof Node && !rootRef.current.contains(e.target)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open]);

  if (closedTabs.length === 0) return null;

  return (
    <div ref={rootRef} className="relative shrink-0">
      <button
        type="button"
        aria-label="添加检视页签"
        aria-expanded={open}
        title="重新打开已关闭的检视页签"
        onClick={() => setOpen((v) => !v)}
        className="ui-transition inline-flex h-6 w-6 items-center justify-center rounded-md text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
      >
        <PlusIcon className="h-3.5 w-3.5" />
      </button>
      {open && (
        <div
          role="menu"
          data-inspector-add-menu="true"
          className="absolute right-0 top-7 z-30 min-w-32 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-1 shadow-xl"
        >
          {closedTabs.map((tab) => (
            <button
              key={tab}
              type="button"
              role="menuitem"
              onClick={() => {
                setOpen(false);
                onOpenTab(tab);
              }}
              className="flex w-full items-center rounded px-2.5 py-1 text-left text-xs text-[var(--text-primary)] hover:bg-[var(--bg-card)] ui-transition"
            >
              {TAB_LABEL_PARTS[tab].short}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export function InspectorTabBar(props: InspectorTabBarProps) {
  const {
    openTabs = ALL_INSPECTOR_TABS,
    activeTab,
    diffFileCount,
    hasWorktree,
    hasTask,
    hasLogWarning,
    onChangeTab,
    onCloseTab,
    onOpenTab,
  } = props;
  const closedTabs = getClosedInspectorTabs(openTabs);
  const isDisabled = (tab: InspectorTab): boolean =>
    (tab === "diff" && !hasWorktree && activeTab !== "diff") ||
    (tab === "log" && !hasTask && activeTab !== "log");

  return (
    <div className="flex min-w-0 flex-1 items-center gap-0.5">
      <div className="flex min-w-0 items-center gap-0.5 overflow-x-auto">
        {openTabs.map((tab) => {
          const selected = activeTab === tab;
          const shortLabel = TAB_LABEL_PARTS[tab].short;
          return (
            <div
              key={tab}
              data-inspector-tab={tab}
              className={`ui-transition group inline-flex shrink-0 items-center gap-0.5 rounded-md ${
                selected
                  ? "bg-[var(--bg-elevated)] text-[var(--text-primary)]"
                  : "text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)]/60 hover:text-[var(--text-primary)]"
              }`}
            >
              <button
                type="button"
                disabled={isDisabled(tab)}
                onClick={() => onChangeTab(tab)}
                onMouseDown={(e) => {
                  if (e.button === 1 && onCloseTab) e.preventDefault();
                }}
                onAuxClick={(e) => {
                  if (e.button === 1 && onCloseTab) {
                    e.preventDefault();
                    onCloseTab(tab);
                  }
                }}
                className="inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-2xs font-medium whitespace-nowrap disabled:cursor-not-allowed disabled:opacity-45"
              >
                <InspectorTabLabel tab={tab} diffFileCount={diffFileCount} />
                {tab === "log" && hasLogWarning && (
                  <StatusDot tone="warning" sizeClass="h-1.5 w-1.5" label="日志含警告" />
                )}
              </button>
              {onCloseTab && (
                <button
                  type="button"
                  aria-label={`关闭 ${shortLabel}`}
                  title={`关闭 ${shortLabel}（中键亦可关闭）`}
                  onClick={() => onCloseTab(tab)}
                  className="ui-transition mr-0.5 rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-canvas)] hover:text-[var(--text-primary)]"
                >
                  <CloseIcon className="h-2.5 w-2.5" />
                </button>
              )}
            </div>
          );
        })}
      </div>
      {onOpenTab && <InspectorAddMenu closedTabs={closedTabs} onOpenTab={onOpenTab} />}
    </div>
  );
}
