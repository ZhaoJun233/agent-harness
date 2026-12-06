import type { EditorTab } from "../hooks/editorTabsState";
import type { EditorSelectionInfo } from "./CodeMirrorSurface";
import { CopyIcon, PanelIcon, RefreshIcon, TerminalIcon } from "./Icons";

export interface EditorScopeControl {
  readonly treeOpen: boolean;
  readonly sourceWorktreeId: string | null;
  readonly rootLabel: string;
  readonly worktreeOptions: ReadonlyArray<{ readonly id: string; readonly label: string }>;
  readonly onToggleTree: () => void;
  readonly onChangeSourceWorktreeId: (id: string | null) => void;
  readonly onRefreshTree: () => void;
}

function formatSelectionRange(selection: EditorSelectionInfo | null): string {
  if (!selection) return "";
  return selection.startLine === selection.endLine
    ? `L${selection.startLine}`
    : `L${selection.startLine}-L${selection.endLine}`;
}

function EditorScopeSegment({ scope }: { readonly scope: EditorScopeControl }) {
  return (
    <div className="flex shrink-0 items-center gap-1">
      <button
        type="button"
        data-testid="toggle-file-tree"
        aria-label={scope.treeOpen ? "折叠文件树" : "展开文件树"}
        aria-pressed={scope.treeOpen}
        title={scope.treeOpen ? "折叠文件树" : "展开文件树"}
        onClick={scope.onToggleTree}
        className={`ui-transition shrink-0 rounded p-1 ${
          scope.treeOpen
            ? "bg-[var(--bg-elevated)] text-[var(--text-primary)]"
            : "text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
        }`}
      >
        <PanelIcon className="h-3.5 w-3.5" />
      </button>
      <select
        aria-label="切换文件预览源"
        value={scope.sourceWorktreeId ?? ""}
        onChange={(e) => scope.onChangeSourceWorktreeId(e.target.value || null)}
        className="ui-transition w-28 shrink-0 truncate rounded bg-[var(--bg-canvas)]/80 px-2 py-0.5 font-mono text-2xs text-[var(--text-primary)] hover:bg-[var(--bg-elevated)] @[520px]:w-36"
      >
        <option value="">主仓库（{scope.rootLabel || "HEAD"}）</option>
        {scope.worktreeOptions.map((item) => (
          <option key={item.id} value={item.id}>
            {item.label}
          </option>
        ))}
      </select>
      <button
        type="button"
        title="刷新文件树"
        aria-label="刷新文件树"
        onClick={scope.onRefreshTree}
        className="ui-transition shrink-0 rounded p-1 text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
      >
        <RefreshIcon className="h-3 w-3" />
      </button>
    </div>
  );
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
  const ghostCls =
    "ui-transition inline-flex items-center gap-1 rounded px-2 py-0.5 text-2xs text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]";
  return (
    <div className="flex shrink-0 flex-wrap items-center gap-1">
      {tab.editable && (
        <button
          type="button"
          disabled={!dirty || tab.saving}
          onClick={opts.onSave}
          className="ui-transition rounded bg-emerald-600 px-2 py-0.5 text-2xs font-medium text-white hover:bg-emerald-500 disabled:cursor-not-allowed disabled:opacity-45"
        >
          {tab.saving ? "保存中..." : "保存 (Ctrl+S)"}
        </button>
      )}
      {showMdToggle && (
        <button type="button" onClick={opts.onToggleMd} className={ghostCls}>
          {mdPreview ? "编辑" : "排版"}
        </button>
      )}
      <button type="button" onClick={opts.onCopy} className={ghostCls}>
        <CopyIcon className="h-3 w-3" />
        {copied ? "已复制" : "复制路径"}
      </button>
      {opts.onInsertPath && (
        <button type="button" onClick={opts.onInsertPath} className={ghostCls}>
          <TerminalIcon className="h-3 w-3" />
          插入路径
        </button>
      )}
      {opts.onSendSelection && (
        <button
          type="button"
          onClick={opts.onSendSelection}
          className="ui-transition inline-flex items-center gap-1 rounded bg-[var(--cta-primary-bg)] px-2 py-0.5 text-2xs font-medium text-[var(--cta-primary-fg)] hover:opacity-90"
        >
          <TerminalIcon className="h-3 w-3" />
          {`发选区到终端 (${rangeLabel})`}
        </button>
      )}
    </div>
  );
}

export function EditorHeaderBar(opts: {
  readonly tab: EditorTab | null;
  readonly scopeControl?: EditorScopeControl;
  readonly copied: boolean;
  readonly mdPreview: boolean;
  readonly selection: EditorSelectionInfo | null;
  readonly onCopy: () => void;
  readonly onToggleMd: () => void;
  readonly onSave: () => void;
  readonly onInsertPath?: () => void;
  readonly onSendSelection?: () => void;
}) {
  const { tab, scopeControl, copied, mdPreview, selection } = opts;
  if (!tab && !scopeControl) return null;
  const dirty = tab !== null && tab.draftContent !== tab.savedContent;
  const isMarkdown =
    tab !== null && (tab.languageHint === "markdown" || tab.relPath.toLowerCase().endsWith(".md"));

  return (
    <div
      data-editor-toolbar="true"
      className="@container flex flex-wrap items-center justify-between gap-x-2 gap-y-1 border-b border-[var(--border-hairline)] bg-[var(--bg-chrome)] px-2.5 py-1"
    >
      <div className="flex min-w-56 flex-1 items-center gap-1.5 overflow-hidden">
        {scopeControl && <EditorScopeSegment scope={scopeControl} />}
        {scopeControl && tab && (
          <span aria-hidden="true" className="shrink-0 text-xs text-[var(--text-muted)]">
            /
          </span>
        )}
        {tab && (
          <>
            <span className="min-w-0 flex-1 truncate font-mono text-xs font-medium text-[var(--text-primary)]">
              {tab.relPath}
            </span>
            <span className="hidden shrink-0 rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 font-mono text-2xs text-[var(--text-muted)] @[580px]:inline-block">
              {tab.languageHint} · {tab.lineCount} 行
            </span>
            {tab.saveFeedback && (
              <span
                className={`shrink-0 text-2xs ${
                  tab.saveFeedback.ok
                    ? "text-[var(--state-completed)]"
                    : "text-[var(--state-danger)]"
                }`}
              >
                {tab.saveFeedback.text}
              </span>
            )}
          </>
        )}
      </div>

      {tab && (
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
      )}
    </div>
  );
}
