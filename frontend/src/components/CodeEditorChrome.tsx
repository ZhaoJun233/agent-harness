import { type EditorTab, isTabDirty } from "../hooks/editorTabsState";
import type { EditorSelectionInfo } from "./CodeMirrorSurface";
import { CopyIcon, TerminalIcon } from "./Icons";

function readonlyReasonText(tab: EditorTab): string {
  if (tab.truncated || tab.readonlyReason === "truncated") {
    return "文件超出 512 KB 可编辑上限，已截断为只读视图。";
  }
  if (tab.readonlyReason === "symlink") {
    return "符号链接文件处于只读保护状态，禁止直接覆盖写入。";
  }
  if (tab.readonlyReason === "protected" || tab.readonlyReason === "protected_dir") {
    return "受保护目录文件处于只读状态，禁止直接写入。";
  }
  return `当前文件为只读状态（${tab.readonlyReason ?? "受保护"}）。`;
}

export function EditorBanners({
  tab,
  runningAgentLabel,
  onReload,
  onForceSave,
}: {
  readonly tab: EditorTab;
  readonly runningAgentLabel: string | null;
  readonly onReload: () => void;
  readonly onForceSave: () => void;
}) {
  const showReadonly = !tab.editable && !tab.redacted && !tab.isBinary;
  return (
    <>
      {runningAgentLabel && (
        <div
          role="status"
          className="border-b border-amber-500/40 bg-amber-500/15 px-3 py-1 text-2xs text-[var(--state-warning)]"
        >
          {`该隔离区正由 ${runningAgentLabel} 运行中，保存时将校验冲突`}
        </div>
      )}
      {tab.conflictMessage && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 border-b border-rose-500/40 bg-[var(--cta-danger-bg)] px-3 py-1.5 text-2xs text-[var(--state-danger)]"
        >
          <span className="min-w-0 flex-1">{tab.conflictMessage}</span>
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              disabled={tab.saving}
              onClick={onReload}
              className="rounded border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 py-0.5 text-3xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-elevated)] disabled:opacity-45"
            >
              重新加载磁盘版本
            </button>
            <button
              type="button"
              disabled={tab.saving}
              onClick={onForceSave}
              className="rounded border border-rose-500/40 bg-rose-600 px-2 py-0.5 text-3xs font-medium text-white hover:bg-rose-500 disabled:opacity-45"
            >
              保留本地强制保存
            </button>
          </div>
        </div>
      )}
      {showReadonly && (
        <div className="border-b border-amber-500/30 bg-amber-500/10 px-3 py-1 text-3xs text-[var(--state-warning)]">
          {readonlyReasonText(tab)}
        </div>
      )}
    </>
  );
}

function formatSelectionRange(selection: EditorSelectionInfo | null): string {
  if (!selection) return "";
  return selection.startLine === selection.endLine
    ? `L${selection.startLine}`
    : `L${selection.startLine}-L${selection.endLine}`;
}

function EditorHeaderActions(opts: {
  readonly tab: EditorTab;
  readonly dirty: boolean;
  readonly isMarkdown: boolean;
  readonly copied: boolean;
  readonly mdPreview: boolean;
  readonly rangeLabel: string;
  readonly onCopy: () => void;
  readonly onToggleMd: () => void;
  readonly onSave: () => void;
  readonly onInsertPath?: () => void;
  readonly onSendSelection?: () => void;
}) {
  const { tab, dirty, isMarkdown, copied, mdPreview, rangeLabel } = opts;
  const showMdToggle = isMarkdown && !tab.redacted && !tab.isBinary;
  return (
    <div className="flex shrink-0 flex-wrap items-center gap-1">
      {tab.editable && (
        <button
          type="button"
          disabled={!dirty || tab.saving}
          onClick={opts.onSave}
          className="rounded bg-emerald-600 px-2 py-0.5 text-3xs font-medium text-white hover:bg-emerald-500 disabled:cursor-not-allowed disabled:opacity-45"
        >
          {tab.saving ? "保存中..." : "保存 (Ctrl+S)"}
        </button>
      )}
      {showMdToggle && (
        <button
          type="button"
          onClick={opts.onToggleMd}
          className="rounded border border-[var(--border-subtle)] px-1.5 py-0.5 text-3xs text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)]"
        >
          {mdPreview ? "编辑" : "排版"}
        </button>
      )}
      <button
        type="button"
        onClick={opts.onCopy}
        className="inline-flex items-center gap-1 rounded border border-[var(--border-subtle)] px-1.5 py-0.5 text-3xs text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)]"
      >
        <CopyIcon className="h-3 w-3" />
        {copied ? "已复制" : "复制路径"}
      </button>
      {opts.onInsertPath && (
        <button
          type="button"
          onClick={opts.onInsertPath}
          className="inline-flex items-center gap-1 rounded border border-[var(--border-subtle)] px-1.5 py-0.5 text-3xs text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)]"
        >
          <TerminalIcon className="h-3 w-3" />
          插入路径
        </button>
      )}
      {opts.onSendSelection && (
        <button
          type="button"
          onClick={opts.onSendSelection}
          className="inline-flex items-center gap-1 rounded bg-[var(--cta-primary-bg)] px-2 py-0.5 text-3xs font-medium text-[var(--cta-primary-fg)] hover:opacity-90"
        >
          <TerminalIcon className="h-3 w-3" />
          {`发选区到终端 (${rangeLabel})`}
        </button>
      )}
    </div>
  );
}

export function EditorHeaderBar(opts: {
  readonly tab: EditorTab;
  readonly copied: boolean;
  readonly mdPreview: boolean;
  readonly selection: EditorSelectionInfo | null;
  readonly onCopy: () => void;
  readonly onToggleMd: () => void;
  readonly onSave: () => void;
  readonly onInsertPath?: () => void;
  readonly onSendSelection?: () => void;
}) {
  const { tab, copied, mdPreview, selection } = opts;
  const dirty = isTabDirty(tab);
  const isMarkdown = tab.languageHint === "markdown" || tab.relPath.toLowerCase().endsWith(".md");

  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-hairline)] bg-[var(--bg-chrome)] px-3 py-1.5">
      <div className="flex min-w-0 items-center gap-2">
        <span className="truncate font-mono text-2xs font-medium text-[var(--text-primary)]">
          {tab.relPath}
        </span>
        <span className="shrink-0 rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 font-mono text-3xs text-[var(--text-muted)]">
          {tab.languageHint} · {tab.lineCount} 行
        </span>
        {tab.saveFeedback && (
          <span
            className={`shrink-0 text-3xs ${
              tab.saveFeedback.ok ? "text-[var(--state-completed)]" : "text-[var(--state-danger)]"
            }`}
          >
            {tab.saveFeedback.text}
          </span>
        )}
      </div>

      <EditorHeaderActions
        tab={tab}
        dirty={dirty}
        isMarkdown={isMarkdown}
        copied={copied}
        mdPreview={mdPreview}
        rangeLabel={formatSelectionRange(selection)}
        onCopy={opts.onCopy}
        onToggleMd={opts.onToggleMd}
        onSave={opts.onSave}
        onInsertPath={opts.onInsertPath}
        onSendSelection={opts.onSendSelection}
      />
    </div>
  );
}
