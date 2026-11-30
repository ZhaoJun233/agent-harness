import { useRef, useState } from "react";
import type { PreviewFeedback } from "../hooks/usePreviewSession";
import {
  type BridgeHierarchyDirection,
  type CdpStatusResponse,
  type DesignElementSelection,
  type DesignNoteResponse,
  MAX_DESIGN_USER_NOTE_LEN,
  mergeConsoleErrors,
} from "../types/designMode";
import type { DesignAssets } from "../types/protocol";
import { DesignCdpToggle } from "./DesignCdpToggle";
import { DesignSelectionMeta } from "./DesignSelectionMeta";

export interface DesignSelectionCardProps {
  readonly selection: DesignElementSelection;
  readonly consoleErrors: readonly string[];
  readonly savingNote: boolean;
  readonly noteFeedback: PreviewFeedback | null;
  readonly cdpStatus: CdpStatusResponse | null;
  readonly captureWithCdp: boolean;
  readonly focusedTerminalRunning?: boolean;
  readonly onToggleCaptureWithCdp: (next: boolean) => void;
  readonly onNavigate: (direction: BridgeHierarchyDirection, index?: number) => void;
  readonly onClear: () => void;
  readonly onSubmitNote: (userNote: string) => Promise<DesignNoteResponse | null>;
  readonly onInsertSnippetToTerminal?: (text: string) => unknown;
  readonly onCreateDesignTask?: (title: string, prompt: string, assets: DesignAssets) => void;
}

function formatSourceHint(selection: DesignElementSelection): string | null {
  const hint = selection.sourceHint;
  if (!hint) return null;
  const loc = hint.lineNumber !== null ? `${hint.fileName}:${hint.lineNumber}` : hint.fileName;
  return hint.componentName ? `${hint.componentName} · ${loc}` : loc;
}

export function DesignSelectionCard(props: DesignSelectionCardProps) {
  const {
    selection,
    consoleErrors,
    savingNote,
    noteFeedback,
    cdpStatus,
    captureWithCdp,
    onToggleCaptureWithCdp,
    onNavigate,
    onClear,
    onSubmitNote,
    onInsertSnippetToTerminal,
    onCreateDesignTask,
  } = props;
  const [note, setNote] = useState("");
  const [noticeState, setNoticeState] = useState<{
    readonly key: string;
    readonly text: string;
  } | null>(null);
  const selectionKey = `${selection.pageUrl}::${selection.selector}`;
  const selectionKeyRef = useRef(selectionKey);
  selectionKeyRef.current = selectionKey;
  const insertSnippetRef = useRef(onInsertSnippetToTerminal);
  insertSnippetRef.current = onInsertSnippetToTerminal;
  const createTaskRef = useRef(onCreateDesignTask);
  createTaskRef.current = onCreateDesignTask;
  const focusedRunningRef = useRef(props.focusedTerminalRunning);
  focusedRunningRef.current = props.focusedTerminalRunning;

  const reflowNotice = noticeState?.key === selectionKey ? noticeState.text : null;
  const mergedErrors = mergeConsoleErrors(selection.consoleErrors, consoleErrors);
  const sourceLabel = formatSourceHint(selection);
  const sizeLabel = `${Math.round(selection.boundingRect.width)} × ${Math.round(selection.boundingRect.height)}`;
  const canSubmit = !savingNote && note.trim().length > 0;

  const handleSendToTerminal = async (): Promise<void> => {
    setNoticeState(null);
    const res = await onSubmitNote(note);
    if (!res) return;
    const sent = insertSnippetRef.current ? insertSnippetRef.current(res.terminal_prompt) : false;
    if (sent === false || (sent === undefined && focusedRunningRef.current === false)) {
      setNoticeState({
        key: selectionKeyRef.current,
        text: "批注已落盘，但当前聚焦终端未运行，未能写入终端（请先启动终端后再试）",
      });
    }
    setNote("");
  };

  const handleCreateTask = async (): Promise<void> => {
    setNoticeState(null);
    const res = await onSubmitNote(note);
    if (!res) return;
    createTaskRef.current?.(res.task_title, res.task_prompt, {
      note: res.rel_path,
      screenshot: res.screenshot_rel_path,
    });
    setNote("");
  };

  return (
    <section
      aria-label="Design Mode 选中元素检视卡片"
      className="flex shrink-0 flex-col gap-2 border-t border-[var(--border-subtle)] bg-[var(--bg-card)] px-3 py-2.5 text-xs"
    >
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

      <DesignSelectionMeta
        selection={selection}
        mergedErrors={mergedErrors}
        savingNote={savingNote}
        onNavigate={onNavigate}
      />

      <DesignCdpToggle
        cdpStatus={cdpStatus}
        captureWithCdp={captureWithCdp}
        disabled={savingNote}
        onToggle={onToggleCaptureWithCdp}
      />

      <textarea
        rows={2}
        maxLength={MAX_DESIGN_USER_NOTE_LEN}
        value={note}
        onChange={(e) => setNote(e.target.value)}
        placeholder="描述想如何调整该元素样式或交互..."
        className="w-full resize-none rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)]"
      />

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

      <div className="flex flex-wrap items-center justify-end gap-2">
        <button
          type="button"
          disabled={!canSubmit}
          onClick={() => void handleCreateTask()}
          className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-1 text-2xs font-medium text-[var(--text-primary)] transition hover:opacity-90 disabled:opacity-45"
        >
          转为新建任务
        </button>
        <button
          type="button"
          disabled={!canSubmit}
          onClick={() => void handleSendToTerminal()}
          className="rounded-lg bg-[var(--cta-primary-bg)] px-3 py-1 text-2xs font-semibold text-[var(--cta-primary-fg)] transition hover:opacity-90 disabled:opacity-45"
        >
          {savingNote ? "落盘中..." : "发往聚焦终端"}
        </button>
      </div>
    </section>
  );
}
