import type { EditorTab } from "../hooks/editorTabsState";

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
              className="ui-transition rounded bg-[var(--bg-canvas)] px-2 py-0.5 text-2xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-elevated)] disabled:opacity-45"
            >
              重新加载磁盘版本
            </button>
            <button
              type="button"
              disabled={tab.saving}
              onClick={onForceSave}
              className="ui-transition rounded bg-rose-600 px-2 py-0.5 text-2xs font-medium text-white hover:bg-rose-500 disabled:opacity-45"
            >
              保留本地强制保存
            </button>
          </div>
        </div>
      )}
      {showReadonly && (
        <div className="border-b border-amber-500/30 bg-amber-500/10 px-3 py-1 text-2xs text-[var(--state-warning)]">
          {readonlyReasonText(tab)}
        </div>
      )}
    </>
  );
}
