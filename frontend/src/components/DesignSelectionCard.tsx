import { useRef, useState } from "react";
import {
  clampNumber,
  DESIGN_CARD_DEFAULT_HEIGHT,
  DESIGN_CARD_MAX_HEIGHT,
  DESIGN_CARD_MIN_HEIGHT,
} from "../hooks/layoutPrefsSchema";
import type { PreviewFeedback } from "../hooks/usePreviewSession";
import { useSplitResize } from "../hooks/useSplitResize";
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
import {
  DesignCardFeedback,
  DesignCardFooter,
  DesignSelectionHeader,
  DesignSelectionMeta,
} from "./DesignSelectionMeta";
import { SplitSash } from "./SplitSash";

export interface DesignSelectionCardProps {
  readonly selection: DesignElementSelection;
  readonly consoleErrors: readonly string[];
  readonly savingNote: boolean;
  readonly noteFeedback: PreviewFeedback | null;
  readonly cdpStatus: CdpStatusResponse | null;
  readonly captureWithCdp: boolean;
  readonly focusedTerminalRunning?: boolean;
  readonly collapsed?: boolean;
  readonly height?: number;
  readonly maxHeight?: number;
  readonly onToggleCollapse?: () => void;
  readonly onCommitHeight?: (heightPx: number) => void;
  readonly onResetHeight?: () => void;
  readonly onToggleCaptureWithCdp: (next: boolean) => void;
  readonly onNavigate: (direction: BridgeHierarchyDirection, index?: number) => void;
  readonly onClear: () => void;
  readonly onSubmitNote: (userNote: string) => Promise<DesignNoteResponse | null>;
  readonly onInsertSnippetToTerminal?: (text: string) => unknown;
  readonly onCreateDesignTask?: (title: string, prompt: string, assets: DesignAssets) => void;
  readonly onSendToGoalDraft?: (
    res: DesignNoteResponse,
    selection: DesignElementSelection,
    userNote: string,
  ) => void;
}

function computeBoundedCardHeight(
  heightProp: number | undefined,
  localHeight: number,
  maxHeightProp: number | undefined,
) {
  const maxHeight = Math.max(DESIGN_CARD_MIN_HEIGHT, maxHeightProp ?? DESIGN_CARD_MAX_HEIGHT);
  const targetHeight = clampNumber(
    heightProp ?? localHeight,
    DESIGN_CARD_MIN_HEIGHT,
    maxHeight,
    DESIGN_CARD_DEFAULT_HEIGHT,
  );
  return { maxHeight, targetHeight };
}

export function DesignSelectionCard(props: DesignSelectionCardProps) {
  const { selection, consoleErrors, savingNote, onNavigate, onClear, onSubmitNote } = props;
  const [note, setNote] = useState("");
  const [localCollapsed, setLocalCollapsed] = useState(false);
  const [localHeight, setLocalHeight] = useState(DESIGN_CARD_DEFAULT_HEIGHT);
  const [noticeState, setNoticeState] = useState<{
    readonly key: string;
    readonly text: string;
  } | null>(null);
  const selectionKey = `${selection.pageUrl}::${selection.selector}`;
  const selectionKeyRef = useRef(selectionKey);
  selectionKeyRef.current = selectionKey;
  const insertSnippetRef = useRef(props.onInsertSnippetToTerminal);
  insertSnippetRef.current = props.onInsertSnippetToTerminal;
  const createTaskRef = useRef(props.onCreateDesignTask);
  createTaskRef.current = props.onCreateDesignTask;
  const sendGoalDraftRef = useRef(props.onSendToGoalDraft);
  sendGoalDraftRef.current = props.onSendToGoalDraft;
  const focusedRunningRef = useRef(props.focusedTerminalRunning);
  focusedRunningRef.current = props.focusedTerminalRunning;

  const effectiveCollapsed = props.collapsed ?? localCollapsed;
  const { maxHeight, targetHeight } = computeBoundedCardHeight(
    props.height,
    localHeight,
    props.maxHeight,
  );
  const toggleCollapse = props.onToggleCollapse ?? (() => setLocalCollapsed((v) => !v));

  const cardResize = useSplitResize({
    axis: "row",
    invert: true,
    value: targetHeight,
    min: DESIGN_CARD_MIN_HEIGHT,
    max: maxHeight,
    onCommit: props.onCommitHeight ?? setLocalHeight,
    onReset: props.onResetHeight ?? (() => setLocalHeight(DESIGN_CARD_DEFAULT_HEIGHT)),
  });
  const activeHeight = cardResize.liveValue ?? targetHeight;
  const reflowNotice = noticeState?.key === selectionKey ? noticeState.text : null;
  const canSubmit = !savingNote && note.trim().length > 0;

  const submitWith = async (onDone: (res: DesignNoteResponse) => void): Promise<void> => {
    setNoticeState(null);
    const res = await onSubmitNote(note);
    if (!res) return;
    onDone(res);
    setNote("");
  };
  const handleSendToTerminal = () =>
    submitWith((res) => {
      const sent = insertSnippetRef.current ? insertSnippetRef.current(res.terminal_prompt) : false;
      if (sent === false || (sent === undefined && focusedRunningRef.current === false)) {
        setNoticeState({
          key: selectionKeyRef.current,
          text: "批注已落盘，但当前聚焦终端未运行，未能写入终端（请先启动终端后再试）",
        });
      }
    });
  const handleCreateTask = () =>
    submitWith((res) =>
      createTaskRef.current?.(res.task_title, res.task_prompt, {
        note: res.rel_path,
        screenshot: res.screenshot_rel_path,
      }),
    );
  const handleSendToGoalDraft = () => {
    const capturedNote = note;
    return submitWith((res) => sendGoalDraftRef.current?.(res, selection, capturedNote));
  };

  if (effectiveCollapsed) {
    return (
      <section
        aria-label="Design Mode 选中元素检视卡片"
        data-design-card-collapsed="true"
        className="flex shrink-0 flex-col border-t border-[var(--border-subtle)] bg-[var(--bg-card)] px-3 py-2 text-xs"
      >
        <DesignSelectionHeader
          selection={selection}
          savingNote={savingNote}
          collapsed
          onToggleCollapse={toggleCollapse}
          onNavigate={onNavigate}
          onClear={onClear}
        />
      </section>
    );
  }

  return (
    <>
      <SplitSash
        axis="row"
        label="调整 Design Mode 卡片高度"
        valueNow={activeHeight}
        valueMin={DESIGN_CARD_MIN_HEIGHT}
        valueMax={maxHeight}
        valueText={`${activeHeight} px`}
        dragging={cardResize.dragging}
        badgeText={`${activeHeight} px`}
        onPointerDown={cardResize.handlePointerDown}
        onDoubleClick={cardResize.handleDoubleClick}
        onKeyDown={cardResize.handleKeyDown}
      />
      <section
        aria-label="Design Mode 选中元素检视卡片"
        data-design-card-collapsed="false"
        style={{ height: `${activeHeight}px` }}
        className="flex shrink-0 flex-col gap-2 overflow-hidden bg-[var(--bg-card)] px-3 py-2.5 text-xs"
      >
        <DesignSelectionHeader
          selection={selection}
          savingNote={savingNote}
          collapsed={false}
          onToggleCollapse={toggleCollapse}
          onNavigate={onNavigate}
          onClear={onClear}
        />

        <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto pr-0.5">
          <DesignSelectionMeta
            selection={selection}
            mergedErrors={mergeConsoleErrors(selection.consoleErrors, consoleErrors)}
            savingNote={savingNote}
            onNavigate={onNavigate}
          />
          <DesignCdpToggle
            cdpStatus={props.cdpStatus}
            captureWithCdp={props.captureWithCdp}
            disabled={savingNote}
            onToggle={props.onToggleCaptureWithCdp}
          />
          <textarea
            rows={2}
            maxLength={MAX_DESIGN_USER_NOTE_LEN}
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder="描述想如何调整该元素样式或交互..."
            className="w-full shrink-0 resize-none rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)]"
          />
          <DesignCardFeedback noteFeedback={props.noteFeedback} reflowNotice={reflowNotice} />
        </div>

        <DesignCardFooter
          savingNote={savingNote}
          canSubmit={canSubmit}
          onCreateTask={() => void handleCreateTask()}
          onSendToGoalDraft={
            props.onSendToGoalDraft ? () => void handleSendToGoalDraft() : undefined
          }
          onSendToTerminal={() => void handleSendToTerminal()}
        />
      </section>
    </>
  );
}
