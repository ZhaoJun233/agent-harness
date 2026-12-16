import type { ITheme } from "@xterm/xterm";
import { useEffect, useRef, useState } from "react";
import { resolveAgentDisplayName } from "../hooks/useAgentAliases";
import { useAgentTerminal } from "../hooks/useAgentTerminal";
import { isSlotBusy } from "../hooks/useWorkbenchLayout";
import type { AgentSlotState, WsConnectionState } from "../types/protocol";
import { AGENT_STATUS_META } from "../types/statusMeta";
import { CloseIcon, MaximizeIcon } from "./Icons";
import { InlineRenameInput } from "./InlineRenameInput";
import { ManualReview } from "./ManualReview";
import { StatusDot } from "./StatusDot";
import { TerminalEmptyOverlay, TerminalResidualBanner } from "./TerminalEmptyOverlay";

export interface TerminalPaneProps {
  readonly closing?: boolean;
  readonly workspaceId: string;
  readonly slot: AgentSlotState;
  readonly displayName?: string;
  readonly isAlias?: boolean;
  readonly isFocused: boolean;
  readonly isExpanded: boolean;
  readonly editing: boolean;
  readonly busy: boolean;
  readonly canStart: boolean;
  readonly xtermTheme: ITheme;
  readonly fontSize: number;
  readonly onFocus: (agentId: string) => void;
  readonly onToggleExpand: (agentId: string) => void;
  readonly onStartRename: (agentId: string) => void;
  readonly onCommitRename: (agentId: string, nextName: string) => void;
  readonly onCancelRename: () => void;
  readonly onRegisterWriter: (terminalKey: string, writer: ((text: string) => void) | null) => void;
  readonly onStartManual: (agentId: string) => void;
  readonly onKill: (agentId: string) => void;
  readonly onInspect: (slot: AgentSlotState) => void;
  readonly onClose?: (agentId: string) => void;
}

function PaneHeaderActions(opts: {
  readonly props: TerminalPaneProps;
  readonly title: string;
  readonly running: boolean;
  readonly onClear: () => void;
}) {
  const { props, title, running, onClear } = opts;
  const { slot, isExpanded, busy, canStart } = props;
  return (
    <div className="ml-auto flex max-w-full shrink-0 flex-wrap items-center justify-end gap-1">
      {(slot.worktree_id || slot.current_task_id) && (
        <button
          type="button"
          onClick={() => props.onInspect(slot)}
          className="ui-transition rounded px-1.5 py-0.5 text-2xs text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
        >
          Diff
        </button>
      )}
      <button
        type="button"
        onClick={onClear}
        className="ui-transition rounded px-1.5 py-0.5 text-2xs text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
      >
        清屏
      </button>
      <ManualReview workspaceId={props.workspaceId} agentId={slot.agent_id} />
      <button
        type="button"
        title={isExpanded ? "还原网格视图" : "展开单终端"}
        aria-label={isExpanded ? "还原网格视图" : "展开单终端"}
        onClick={() => props.onToggleExpand(slot.agent_id)}
        className="ui-transition rounded p-1 text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
      >
        <MaximizeIcon className="h-3 w-3" />
      </button>
      {running ? (
        <button
          type="button"
          disabled={busy}
          onClick={() => props.onKill(slot.agent_id)}
          className="ui-transition rounded bg-rose-600 px-2 py-0.5 text-2xs font-medium text-white hover:bg-rose-500 disabled:opacity-50"
        >
          强杀
        </button>
      ) : (
        <button
          type="button"
          disabled={busy || !canStart}
          onClick={() => props.onStartManual(slot.agent_id)}
          className="ui-transition rounded bg-[var(--cta-primary-bg)] px-2 py-0.5 text-2xs font-semibold text-[var(--cta-primary-fg)] hover:opacity-90 disabled:opacity-45"
        >
          启动
        </button>
      )}
      {props.onClose && (
        <button
          type="button"
          title={`关闭 ${title}`}
          aria-label={`关闭终端 ${title}`}
          onClick={() => props.onClose?.(slot.agent_id)}
          className="ui-transition rounded p-1 text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
        >
          <CloseIcon className="h-3 w-3" />
        </button>
      )}
    </div>
  );
}

function PaneHeader(opts: {
  readonly props: TerminalPaneProps;
  readonly wsStatus: WsConnectionState;
  readonly onClear: () => void;
}) {
  const { props, wsStatus, onClear } = opts;
  const { slot, isAlias, editing, isFocused } = props;
  const title = props.displayName ?? resolveAgentDisplayName(slot.agent_id);
  const meta = AGENT_STATUS_META[slot.status];
  const running = isSlotBusy(slot);

  return (
    <div
      className={`ui-transition @container flex shrink-0 flex-wrap items-center justify-between gap-x-2 gap-y-1 overflow-hidden border-b border-[var(--border-hairline)] px-2.5 py-1.5 ${
        isFocused ? "bg-[var(--bg-elevated)]/70" : "bg-[var(--bg-chrome)]"
      }`}
    >
      <div className="flex min-w-[8rem] flex-1 items-center gap-1.5 overflow-hidden">
        <StatusDot tone={meta.tone} pulse={meta.pulse} label={meta.label} />
        {editing ? (
          <InlineRenameInput
            initialValue={isAlias ? title : ""}
            placeholder={slot.agent_id}
            onCommit={(next) => props.onCommitRename(slot.agent_id, next)}
            onCancel={props.onCancelRename}
            className="w-28"
          />
        ) : (
          <button
            type="button"
            title={`${title}（双击重命名）`}
            onDoubleClick={() => props.onStartRename(slot.agent_id)}
            className="min-w-[7ch] truncate text-left font-mono text-xs font-semibold text-[var(--text-primary)]"
          >
            {title}
          </button>
        )}
        <span className="truncate rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 text-2xs text-[var(--text-secondary)]">
          {slot.preset_id}
        </span>
        {slot.current_task_id && (
          <span className="hidden shrink-0 rounded bg-sky-500/12 px-1.5 py-0.5 font-mono text-2xs text-[var(--state-running)] @[28rem]:inline">
            #{slot.current_task_id.slice(0, 8)}
          </span>
        )}
        {wsStatus !== "open" && (
          <span className="shrink-0 text-2xs text-[var(--state-warning)]">WS:{wsStatus}</span>
        )}
      </div>

      <PaneHeaderActions props={props} title={title} running={running} onClear={onClear} />
    </div>
  );
}

export function TerminalPane(props: TerminalPaneProps) {
  const { workspaceId, slot, isFocused, xtermTheme, fontSize, onRegisterWriter } = props;
  const isRunning = isSlotBusy(slot);
  const { containerRef, wsStatus, hasOutput, clearTerminal } = useAgentTerminal({
    closing: props.closing,
    workspaceId,
    agentId: slot.agent_id,
    guardedShell: slot.preset_id === "shell",
    activePid: slot.pid,
    xtermTheme,
    fontSize,
    onRegisterWriter,
  });

  const hadActiveRef = useRef(false);
  const [hadCompletedRun, setHadCompletedRun] = useState(false);
  const [residualDismissed, setResidualDismissed] = useState(false);

  useEffect(() => {
    if (isRunning) {
      hadActiveRef.current = true;
      setHadCompletedRun(false);
      setResidualDismissed(false);
    } else if (hadActiveRef.current) {
      hadActiveRef.current = false;
      setHadCompletedRun(true);
    }
  }, [isRunning]);

  const handleClear = (): void => {
    clearTerminal();
    setHadCompletedRun(false);
    setResidualDismissed(false);
  };

  return (
    <section
      aria-label={`${props.displayName ?? slot.agent_id} 终端面板`}
      data-focused={isFocused ? "true" : "false"}
      onFocusCapture={() => props.onFocus(slot.agent_id)}
      className="relative flex h-full min-h-0 flex-col overflow-hidden bg-[var(--bg-terminal)]"
    >
      <div
        aria-hidden="true"
        data-focus-accent="true"
        className={`ui-transition pointer-events-none absolute inset-x-0 top-0 z-10 h-[2px] ${
          isFocused ? "bg-[var(--state-running)]" : "bg-transparent"
        }`}
      />
      <PaneHeader props={props} wsStatus={wsStatus} onClear={handleClear} />

      {slot.last_error && (
        <div className="max-h-24 overflow-y-auto break-words border-b border-rose-500/30 bg-[var(--cta-danger-bg)] px-3 py-1 text-2xs text-[var(--state-danger)]">
          {slot.last_error}
        </div>
      )}

      <TerminalResidualBanner
        visible={!isRunning && hasOutput && hadCompletedRun && !residualDismissed}
        onClear={handleClear}
        onDismiss={() => setResidualDismissed(true)}
      />

      <div className="relative min-h-0 flex-1 p-1.5">
        <div ref={containerRef} className="h-full w-full" />
        <TerminalEmptyOverlay isBusy={isRunning} hasOutput={hasOutput} />
      </div>
    </section>
  );
}
