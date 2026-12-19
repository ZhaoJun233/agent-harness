import { useState } from "react";
import type { PreviewFeedback } from "../hooks/usePreviewSession";
import type { BridgeHierarchyDirection, DesignElementSelection } from "../types/designMode";

const MAX_STYLE_CHIPS = 10;

function formatSourceHint(selection: DesignElementSelection): string | null {
  const hint = selection.sourceHint;
  if (!hint) return null;
  const loc = hint.lineNumber !== null ? `${hint.fileName}:${hint.lineNumber}` : hint.fileName;
  return hint.componentName ? `${hint.componentName} · ${loc}` : loc;
}

export function DesignSelectionHeader(opts: {
  readonly selection: DesignElementSelection;
  readonly savingNote: boolean;
  readonly collapsed: boolean;
  readonly onToggleCollapse: () => void;
  readonly onNavigate: (direction: BridgeHierarchyDirection, index?: number) => void;
  readonly onClear: () => void;
}) {
  const { selection, savingNote, collapsed, onToggleCollapse, onNavigate, onClear } = opts;
  const sourceLabel = formatSourceHint(selection);
  const sizeLabel = `${Math.round(selection.boundingRect.width)} × ${Math.round(selection.boundingRect.height)}`;

  return (
    <div className="flex flex-wrap items-center justify-between gap-1.5">
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        <code className="max-w-[220px] truncate rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 font-mono text-2xs text-[var(--state-running)]">
          {selection.selector}
        </code>
        <span className="rounded border border-[var(--border-hairline)] px-1.5 py-0.5 font-mono text-3xs text-[var(--text-secondary)] tabular-nums">
          {sizeLabel}
        </span>
        {sourceLabel && (
          <span
            title={sourceLabel}
            className="max-w-[200px] truncate rounded border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-1.5 py-0.5 font-mono text-3xs text-[var(--text-secondary)]"
          >
            {sourceLabel}
          </span>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-1">
        {!collapsed && (
          <>
            <button
              type="button"
              disabled={savingNote || !selection.hasParent}
              onClick={() => onNavigate("parent")}
              className="rounded border border-[var(--border-subtle)] px-1.5 py-0.5 text-3xs text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] disabled:opacity-40"
            >
              父级 ↑
            </button>
            <button
              type="button"
              disabled={savingNote || !selection.hasChild}
              onClick={() => onNavigate("child")}
              className="rounded border border-[var(--border-subtle)] px-1.5 py-0.5 text-3xs text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] disabled:opacity-40"
            >
              子级 ↓
            </button>
          </>
        )}
        <button
          type="button"
          data-testid="toggle-design-card-collapse"
          aria-label={collapsed ? "展开批注卡片" : "折叠批注卡片"}
          aria-expanded={!collapsed}
          onClick={onToggleCollapse}
          className="rounded border border-[var(--border-subtle)] px-1.5 py-0.5 text-3xs text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
        >
          {collapsed ? "展开" : "收起"}
        </button>
        <button
          type="button"
          disabled={savingNote}
          onClick={onClear}
          className="rounded border border-[var(--border-subtle)] px-1.5 py-0.5 text-3xs text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] disabled:opacity-40"
        >
          清除选区
        </button>
      </div>
    </div>
  );
}

export function DesignCardFeedback({
  noteFeedback,
  reflowNotice,
}: {
  readonly noteFeedback: PreviewFeedback | null;
  readonly reflowNotice: string | null;
}) {
  return (
    <>
      {noteFeedback && (
        <div
          className={`rounded px-2 py-1 text-3xs ${
            noteFeedback.ok
              ? "bg-emerald-500/10 text-[var(--state-completed)]"
              : "bg-[var(--cta-danger-bg)] text-[var(--state-danger)]"
          }`}
        >
          {noteFeedback.text}
        </div>
      )}
      {reflowNotice && (
        <div
          role="status"
          className="rounded border border-amber-500/35 bg-amber-500/10 px-2 py-1 text-3xs text-[var(--state-warning)]"
        >
          {reflowNotice}
        </div>
      )}
    </>
  );
}

export function DesignCardFooter({
  savingNote,
  canSubmit,
  onCreateTask,
  onSendToGoalDraft,
  onSendToTerminal,
}: {
  readonly savingNote: boolean;
  readonly canSubmit: boolean;
  readonly onCreateTask: () => void;
  readonly onSendToGoalDraft?: () => void;
  readonly onSendToTerminal: () => void;
}) {
  return (
    <div className="flex shrink-0 flex-wrap items-center justify-end gap-2">
      <button
        type="button"
        disabled={!canSubmit}
        onClick={onCreateTask}
        className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-1 text-2xs font-medium text-[var(--text-primary)] transition hover:opacity-90 disabled:opacity-45"
      >
        转为新建任务
      </button>
      {onSendToGoalDraft && (
        <button
          type="button"
          data-design-send-goal-draft="true"
          disabled={!canSubmit}
          onClick={onSendToGoalDraft}
          className="rounded-lg border border-sky-500/40 bg-sky-500/12 px-3 py-1 text-2xs font-medium text-[var(--state-running)] transition hover:bg-sky-500/20 disabled:opacity-45"
        >
          发送到新 Goal 草稿
        </button>
      )}
      <button
        type="button"
        disabled={!canSubmit}
        onClick={onSendToTerminal}
        className="rounded-lg bg-[var(--cta-primary-bg)] px-3 py-1 text-2xs font-semibold text-[var(--cta-primary-fg)] transition hover:opacity-90 disabled:opacity-45"
      >
        {savingNote ? "落盘中..." : "发往聚焦终端"}
      </button>
    </div>
  );
}

export function DesignSelectionMeta(opts: {
  readonly selection: DesignElementSelection;
  readonly mergedErrors: readonly string[];
  readonly savingNote: boolean;
  readonly onNavigate: (direction: BridgeHierarchyDirection, index?: number) => void;
}) {
  const { selection, mergedErrors, savingNote, onNavigate } = opts;
  const [errorsExpanded, setErrorsExpanded] = useState(false);

  const styleEntries = Object.entries(selection.computedStyles)
    .filter(([, val]) => val.trim().length > 0)
    .slice(0, MAX_STYLE_CHIPS);
  const crumbItems = selection.breadcrumbs.map((crumb, idx) => ({
    crumb,
    idx,
    key: selection.breadcrumbs.slice(0, idx + 1).join(" > "),
  }));

  return (
    <>
      {crumbItems.length > 0 && (
        <div className="flex flex-wrap items-center gap-1 font-mono text-3xs text-[var(--text-muted)]">
          {crumbItems.map(({ crumb, idx, key }) => (
            <span key={key} className="inline-flex items-center gap-1">
              {idx > 0 && <span aria-hidden="true">›</span>}
              <button
                type="button"
                disabled={savingNote}
                onClick={() => onNavigate("index", idx)}
                className="rounded px-1 py-0.5 hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] disabled:opacity-40"
              >
                {crumb}
              </button>
            </span>
          ))}
        </div>
      )}

      {styleEntries.length > 0 && (
        <div className="flex flex-wrap gap-1">
          {styleEntries.map(([prop, value]) => (
            <span
              key={prop}
              className="rounded bg-[var(--bg-canvas)] px-1.5 py-0.5 font-mono text-3xs text-[var(--text-secondary)]"
            >
              {`${prop}: ${value}`}
            </span>
          ))}
        </div>
      )}

      {mergedErrors.length > 0 && (
        <div className="rounded border border-amber-500/35 bg-amber-500/10 px-2 py-1 text-3xs">
          <button
            type="button"
            aria-expanded={errorsExpanded}
            onClick={() => setErrorsExpanded((v) => !v)}
            className="flex w-full items-center justify-between font-medium text-[var(--state-warning)]"
          >
            <span>{`页面报错 (${mergedErrors.length})`}</span>
            <span>{errorsExpanded ? "收起" : "展开"}</span>
          </button>
          {errorsExpanded && (
            <ul className="mt-1 max-h-20 space-y-0.5 overflow-y-auto font-mono text-[var(--text-primary)]">
              {mergedErrors.map((errText) => (
                <li key={errText} className="break-all">
                  {errText}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </>
  );
}
