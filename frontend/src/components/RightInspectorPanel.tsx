import { type ReactNode, useEffect, useState } from "react";
import type { InspectorTab } from "../hooks/useLayoutPreferences";
import { type DiffDrawerTarget, useWorktreeDiff } from "../hooks/useWorktreeDiff";
import type { ParsedDiffFile } from "../types/diff";
import { formatDiffLineRef } from "../types/shellPath";
import { fileAnchorId, type SendDiffLineHandler } from "./DiffFileViewer";
import { InspectorDiffView } from "./InspectorDiffView";
import { InspectorHeader } from "./InspectorHeader";

export interface RightInspectorPanelProps {
  readonly open: boolean;
  readonly width: number;
  readonly fullWidth?: boolean;
  readonly hasExternalSash?: boolean;
  readonly openTabs?: readonly InspectorTab[];
  readonly activeTab: InspectorTab;
  readonly workspaceId: string | null;
  readonly target: DiffDrawerTarget | null;
  readonly targetBranch: string | null;
  readonly aliases: Readonly<Record<string, string>>;
  readonly wideView?: boolean;
  readonly diffSidebarOpen?: boolean;
  readonly diffSidebarWidth?: number;
  readonly filesTabContent?: ReactNode;
  readonly previewTabContent?: ReactNode;
  readonly processLogContent?: ReactNode;
  readonly hasProcess?: boolean;
  readonly onChangeWidth?: (width: number) => void;
  readonly onChangeTab: (tab: InspectorTab) => void;
  readonly onCloseTab?: (tab: InspectorTab) => void;
  readonly onOpenTab?: (tab: InspectorTab) => void;
  readonly onToggleDiffSidebar?: () => void;
  readonly onCommitDiffSidebarWidth?: (width: number) => void;
  readonly onCollapseDiffSidebar?: () => void;
  readonly onResetDiffSidebarWidth?: () => void;
  readonly onToggleWideView?: () => void;
  readonly onInsertSnippetToTerminal?: (token: string) => void;
  readonly onClose: () => void;
  readonly onMutated: () => Promise<void>;
}

const LOG_WARN_RE = /\b(?:ERROR|Traceback|401)\b/i;

function resolvePanelAsideClass(fullWidth?: boolean, hasExternalSash?: boolean): string {
  if (fullWidth) return "flex h-full min-w-0 flex-1 flex-col bg-[var(--bg-card)]";
  const borderCls = hasExternalSash ? "" : "border-l border-[var(--border-hairline)]";
  return `flex h-full max-w-full shrink-0 flex-col bg-[var(--bg-card)] ${borderCls}`;
}

function InspectorBody(opts: {
  readonly activeTab: InspectorTab;
  readonly loading: boolean;
  readonly compact: boolean;
  readonly diffSidebarOpen?: boolean;
  readonly diffSidebarWidth?: number;
  readonly filesTabContent?: ReactNode;
  readonly previewTabContent?: ReactNode;
  readonly processLogContent?: ReactNode;
  readonly parsedFiles: readonly ParsedDiffFile[];
  readonly logText: string;
  readonly selectedFileId: string | null;
  readonly onSelectFile: (id: string) => void;
  readonly onSendDiffLine?: SendDiffLineHandler;
  readonly onToggleDiffSidebar?: () => void;
  readonly onCommitDiffSidebarWidth?: (width: number) => void;
  readonly onCollapseDiffSidebar?: () => void;
  readonly onResetDiffSidebarWidth?: () => void;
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
  if (opts.activeTab === "preview") {
    return (
      opts.previewTabContent ?? (
        <div className="flex flex-1 items-center justify-center p-6 text-center text-xs text-[var(--text-muted)]">
          本地页面预览尚未挂载。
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
    if (opts.processLogContent) return opts.processLogContent;
    return (
      <pre className="flex-1 overflow-auto bg-[var(--bg-terminal)] p-3 font-mono text-2xs leading-relaxed whitespace-pre-wrap text-[var(--text-primary)]">
        {opts.logText || "暂无运行日志记录。"}
      </pre>
    );
  }
  return (
    <InspectorDiffView
      parsedFiles={opts.parsedFiles}
      selectedFileId={opts.selectedFileId}
      compact={opts.compact}
      sidebarOpen={opts.diffSidebarOpen}
      sidebarWidth={opts.diffSidebarWidth}
      onToggleSidebar={opts.onToggleDiffSidebar}
      onCommitSidebarWidth={opts.onCommitDiffSidebarWidth}
      onCollapseSidebar={opts.onCollapseDiffSidebar}
      onResetSidebarWidth={opts.onResetDiffSidebarWidth}
      onSelectFile={opts.onSelectFile}
      onSendDiffLine={opts.onSendDiffLine}
    />
  );
}

function InspectorWorktreeFooter(opts: {
  readonly parsedFiles: readonly ParsedDiffFile[];
  readonly targetBranch: string | null;
  readonly disabled: boolean;
  readonly onRemove: () => void;
  readonly onMerge: () => void;
}) {
  const totalAdd = opts.parsedFiles.reduce((acc, f) => acc + f.additions, 0);
  const totalDel = opts.parsedFiles.reduce((acc, f) => acc + f.deletions, 0);
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-hairline)] bg-[var(--bg-chrome)] px-4 py-2.5">
      <span className="text-2xs text-[var(--text-secondary)] tabular-nums">
        {`将合并至当前分支：${opts.targetBranch ?? "HEAD"}（${opts.parsedFiles.length} 文件，+${totalAdd} -${totalDel}）`}
      </span>
      <div className="flex shrink-0 items-center gap-2">
        <button
          type="button"
          disabled={opts.disabled}
          onClick={opts.onRemove}
          className="rounded-lg border border-rose-500/40 bg-[var(--cta-danger-bg)] px-3 py-1 text-2xs font-medium text-[var(--state-danger)] hover:opacity-90 disabled:opacity-45"
        >
          清理隔离区
        </button>
        <button
          type="button"
          disabled={opts.disabled}
          onClick={opts.onMerge}
          className="rounded-lg bg-emerald-600 px-3.5 py-1 text-2xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-45"
        >
          合并回当前分支
        </button>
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

  useEffect(() => setSelectedFileId(diff.parsedFiles[0]?.id ?? null), [diff.parsedFiles]);

  if (!open) return null;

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

  return (
    <aside
      data-right-inspector="true"
      style={props.fullWidth ? undefined : { width: `${width}px` }}
      className={resolvePanelAsideClass(props.fullWidth, props.hasExternalSash)}
    >
      <InspectorHeader
        openTabs={props.openTabs}
        activeTab={activeTab}
        diffFileCount={diff.parsedFiles.length}
        hasWorktree={Boolean(diff.activeWorktreeId)}
        hasTask={Boolean(target?.taskId || props.hasProcess)}
        hasLogWarning={LOG_WARN_RE.test(diff.logText)}
        target={target}
        aliases={aliases}
        activeWorktreeId={diff.activeWorktreeId}
        baseCommit={diff.baseCommit}
        busy={diff.loading || diff.actionBusy}
        wideView={props.wideView}
        onChangeTab={onChangeTab}
        onCloseTab={props.onCloseTab}
        onOpenTab={props.onOpenTab}
        onToggleWideView={props.onToggleWideView}
        onReload={diff.reload}
        onClose={props.onClose}
      />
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
          compact={!props.fullWidth && width < 520}
          diffSidebarOpen={props.diffSidebarOpen}
          diffSidebarWidth={props.diffSidebarWidth}
          filesTabContent={props.filesTabContent}
          previewTabContent={props.previewTabContent}
          processLogContent={props.processLogContent}
          parsedFiles={diff.parsedFiles}
          logText={diff.logText}
          selectedFileId={selectedFileId}
          onSelectFile={jumpToFile}
          onSendDiffLine={onSendDiffLine}
          onToggleDiffSidebar={props.onToggleDiffSidebar}
          onCommitDiffSidebarWidth={props.onCommitDiffSidebarWidth}
          onCollapseDiffSidebar={props.onCollapseDiffSidebar}
          onResetDiffSidebarWidth={props.onResetDiffSidebarWidth}
        />
      </div>
      {diff.activeWorktreeId && activeTab !== "preview" && (
        <InspectorWorktreeFooter
          parsedFiles={diff.parsedFiles}
          targetBranch={targetBranch}
          disabled={diff.loading || diff.actionBusy}
          onRemove={() => void diff.removeWorktree()}
          onMerge={() => void diff.mergeWorktree()}
        />
      )}
    </aside>
  );
}
