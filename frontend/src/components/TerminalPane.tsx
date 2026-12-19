import type { ITheme } from "@xterm/xterm";
import { useEffect, useRef, useState } from "react";
import { isAgentOsProcessId } from "../hooks/agentOsTerminalSlot";
import { useAgentTerminal } from "../hooks/useAgentTerminal";
import { isSlotBusy } from "../hooks/useWorkbenchLayout";
import type { AgentOsProcess } from "../types/agentOs";
import type { AgentSlotState } from "../types/protocol";
import { ProcessCliBar } from "./ProcessCliBar";
import { TerminalEmptyOverlay, TerminalResidualBanner } from "./TerminalEmptyOverlay";
import { TerminalPaneHeader } from "./TerminalPaneHeader";

export interface TerminalPaneProps {
  readonly closing?: boolean;
  readonly workspaceId: string;
  readonly slot: AgentSlotState;
  readonly process?: AgentOsProcess | null;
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
  readonly onInspectProcess?: (procId: string) => void;
  readonly onMessageProcess?: (procId: string, content: string) => Promise<unknown>;
  readonly onClose?: (agentId: string) => void;
}

export function TerminalPane(props: TerminalPaneProps) {
  const { workspaceId, slot, isFocused, xtermTheme, fontSize, onRegisterWriter } = props;
  const isRunning = isSlotBusy(slot);
  const isProc = isAgentOsProcessId(slot.agent_id);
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
      data-process-readonly-terminal={isProc ? "true" : undefined}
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
      <TerminalPaneHeader
        workspaceId={workspaceId}
        slot={slot}
        displayName={props.displayName}
        isAlias={props.isAlias}
        isFocused={isFocused}
        isExpanded={props.isExpanded}
        editing={props.editing}
        busy={props.busy}
        canStart={props.canStart}
        wsStatus={wsStatus}
        onClear={handleClear}
        onToggleExpand={props.onToggleExpand}
        onStartRename={props.onStartRename}
        onCommitRename={props.onCommitRename}
        onCancelRename={props.onCancelRename}
        onStartManual={props.onStartManual}
        onKill={props.onKill}
        onInspect={props.onInspect}
        onInspectProcess={props.onInspectProcess}
        onClose={props.onClose}
      />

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

      {isProc && (
        <ProcessCliBar
          processId={slot.agent_id}
          process={props.process}
          onSendMessage={props.onMessageProcess}
        />
      )}
    </section>
  );
}
