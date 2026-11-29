import { type ReactNode, useEffect, useRef, useState } from "react";
import {
  clampNumber,
  computeMaxRightPanelWidth,
  type InspectorTab,
} from "../hooks/useLayoutPreferences";
import { type DiffDrawerTarget, useWorktreeDiff } from "../hooks/useWorktreeDiff";
import type { ParsedDiffFile } from "../types/diff";
import { formatDiffLineRef } from "../types/shellPath";
import { DiffFileSidebar } from "./DiffFileSidebar";
import { DiffFileViewer, fileAnchorId, type SendDiffLineHandler } from "./DiffFileViewer";
import { InspectorHeader } from "./InspectorHeader";
import { StatusDot } from "./StatusDot";

export interface RightInspectorPanelProps {
  readonly open: boolean;
  readonly width: number;
  readonly activeTab: InspectorTab;
  readonly workspaceId: string | null;
  readonly target: DiffDrawerTarget | null;
  readonly targetBranch: string | null;
  readonly aliases: Readonly<Record<string, string>>;
  readonly wideView?: boolean;
  readonly filesTabContent?: ReactNode;
  readonly onChangeWidth: (width: number) => void;
  readonly onChangeTab: (tab: InspectorTab) => void;
  readonly onToggleWideView?: () => void;
  readonly onInsertSnippetToTerminal?: (token: string) => void;
  readonly onClose: () => void;
  readonly onMutated: () => Promise<void>;
}

const LOG_WARN_RE = /\b(?:ERROR|Traceback|401)\b/i;

function InspectorBody(opts: {
  readonly activeTab: InspectorTab;
  readonly loading: boolean;
  readonly compact: boolean;
  readonly filesTabContent?: ReactNode;
  readonly parsedFiles: readonly ParsedDiffFile[];
  readonly logText: string;
  readonly selectedFileId: string | null;
  readonly onSelectFile: (id: string) => void;
  readonly onSendDiffLine?: SendDiffLineHandler;
}) {
  if (opts.activeTab === "files") {
    return (
      opts.filesTabContent ?? (
        <div className="flex flex-1 items-center justify-center p-6 text-center text-xs text-[var(--text-muted)]">
          工作区代码编辑与文件浏览尚未挂载。
        </div>
      )
    );
  }
  if (opts.loading) {
    return (
      <div className="flex flex-1 items-center justify-center text-xs text-[var(--text-muted)]">
        正在加载...
      </div>
    );
  }
  if (opts.activeTab === "log") {
    return (
      <pre className="flex-1 overflow-auto bg-[var(--bg-terminal)] p-3 font-mono text-2xs leading-relaxed whitespace-pre-wrap text-[var(--text-primary)]">
        {opts.logText || "暂无运行日志记录。"}
      </pre>
    );
  }
  return (
    <div
      className={`flex min-h-0 flex-1 overflow-hidden ${opts.compact ? "flex-col" : "flex-row"}`}
    >
      <DiffFileSidebar
        files={opts.parsedFiles}
        selectedFileId={opts.selectedFileId}
        compact={opts.compact}
        onSelectFile={opts.onSelectFile}
      />
      <div className="min-h-0 flex-1 overflow-y-auto bg-[var(--bg-canvas)]">
        <DiffFileViewer files={opts.parsedFiles} onSendLineToTerminal={opts.onSendDiffLine} />
      </div>
    </div>
  );
}

export function RightInspectorPanel(props: RightInspectorPanelProps) {
  const { open, width, activeTab, workspaceId, target, targetBranch, aliases, onChangeTab } = props;
  const diff = useWorktreeDiff(workspaceId, target, props.onMutated, (fallback) => {
    if (activeTab === "diff" && fallback === "log") onChangeTab(target?.taskId ? "log" : "files");
    else if (activeTab === "log" && fallback === "diff")
      onChangeTab(target?.worktreeId ? "diff" : "files");
  });
  const [selectedFileId, setSelectedFileId] = useState<string | null>(null);
  const draggingRef = useRef(false);

  useEffect(() => setSelectedFileId(diff.parsedFiles[0]?.id ?? null), [diff.parsedFiles]);

  useEffect(() => {
    const onMove = (e: MouseEvent): void => {
      if (!draggingRef.current) return;
      if (e.buttons === 0) {
        draggingRef.current = false;
        return;
      }
      const maxWidth = computeMaxRightPanelWidth(window.innerWidth);
      props.onChangeWidth(clampNumber(window.innerWidth - e.clientX, 320, maxWidth));
    };
    const onUp = () => {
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
  }, [props.onChangeWidth]);

  if (!open) return null;

  const totalAdd = diff.parsedFiles.reduce((acc, f) => acc + f.additions, 0);
  const totalDel = diff.parsedFiles.reduce((acc, f) => acc + f.deletions, 0);
  const hasLogWarning = LOG_WARN_RE.test(diff.logText);
  const onSendDiffLine: SendDiffLineHandler | undefined = props.onInsertSnippetToTerminal
    ? (filePath, lineNo, kind, content) => {
        const token = formatDiffLineRef(filePath, lineNo, kind, content);
        if (token) props.onInsertSnippetToTerminal?.(token);
      }
    : undefined;
  const jumpToFile = (fileId: string): void => {
    setSelectedFileId(fileId);
    onChangeTab("diff");
    document.getElementById(fileAnchorId(fileId))?.scrollIntoView({ behavior: "smooth" });
  };
  const tabs = [
    { id: "files", label: "代码编辑", disabled: false },
    {
      id: "diff",
      label: `变更 Diff (${diff.parsedFiles.length})`,
      disabled: !diff.activeWorktreeId && activeTab !== "diff",
    },
    { id: "log", label: "运行日志", disabled: !target?.taskId && activeTab !== "log" },
  ] as const;

  return (
    <aside
      style={{ width: `${width}px` }}
      className="fixed inset-y-0 right-0 z-40 flex h-full max-w-full shrink-0 flex-col border-l border-[var(--border-hairline)] bg-[var(--bg-card)] shadow-2xl xl:static xl:z-auto xl:shadow-none"
    >
      <hr
        aria-orientation="vertical"
        aria-label="调整右侧检视面板宽度"
        onMouseDown={() => {
          draggingRef.current = true;
        }}
        className="absolute top-0 left-0 m-0 h-full w-1 cursor-col-resize border-0 hover:bg-[var(--state-running)]/50"
      />
      <InspectorHeader
        target={target}
        aliases={aliases}
        activeWorktreeId={diff.activeWorktreeId}
        baseCommit={diff.baseCommit}
        busy={diff.loading || diff.actionBusy}
        wideView={props.wideView}
        onToggleWideView={props.onToggleWideView}
        onReload={diff.reload}
        onClose={props.onClose}
      />
      <div className="flex items-center gap-1 border-b border-[var(--border-hairline)] bg-[var(--bg-chrome)] px-3 py-1.5 text-xs">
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
      {diff.feedback && (
        <div
          className={`border-b px-4 py-1.5 text-2xs ${
            diff.feedback.ok
              ? "border-emerald-500/30 bg-emerald-500/10 text-[var(--state-completed)]"
              : "border-rose-500/30 bg-[var(--cta-danger-bg)] text-[var(--state-danger)]"
          }`}
        >
          {diff.feedback.text}
        </div>
      )}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        <InspectorBody
          activeTab={activeTab}
          loading={diff.loading}
          compact={width < 520}
          filesTabContent={props.filesTabContent}
          parsedFiles={diff.parsedFiles}
          logText={diff.logText}
          selectedFileId={selectedFileId}
          onSelectFile={jumpToFile}
          onSendDiffLine={onSendDiffLine}
        />
      </div>
      {diff.activeWorktreeId && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-hairline)] bg-[var(--bg-chrome)] px-4 py-2.5">
          <span className="text-2xs text-[var(--text-secondary)] tabular-nums">
            {`将合并至当前分支：${targetBranch ?? "HEAD"}（${diff.parsedFiles.length} 文件，+${totalAdd} -${totalDel}）`}
          </span>
          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              disabled={diff.loading || diff.actionBusy}
              onClick={() => void diff.removeWorktree()}
              className="rounded-lg border border-rose-500/40 bg-[var(--cta-danger-bg)] px-3 py-1 text-2xs font-medium text-[var(--state-danger)] hover:opacity-90 disabled:opacity-45"
            >
              清理隔离区
            </button>
            <button
              type="button"
              disabled={diff.loading || diff.actionBusy}
              onClick={() => void diff.mergeWorktree()}
              className="rounded-lg bg-emerald-600 px-3.5 py-1 text-2xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-45"
            >
              合并回当前分支
            </button>
          </div>
        </div>
      )}
    </aside>
  );
}
