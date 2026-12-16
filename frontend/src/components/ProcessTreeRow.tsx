import { useState } from "react";
import { isImeComposingKeyEvent } from "../hooks/useKeymap";
import type { AgentOsProcess } from "../types/agentOs";
import type { StatusTone } from "../types/statusMeta";
import { StatusDot } from "./StatusDot";

const PROC_STATE_META: Record<
  AgentOsProcess["state"],
  { readonly label: string; readonly tone: StatusTone; readonly pulse: boolean }
> = {
  STARTING: { label: "启动中", tone: "running", pulse: true },
  RUNNING: { label: "运行中", tone: "running", pulse: true },
  PAUSED: { label: "已暂停", tone: "warning", pulse: false },
  WAITING_APPROVAL: { label: "待审批", tone: "warning", pulse: true },
  WAITING_INPUT: { label: "等待答复", tone: "warning", pulse: true },
  COMPLETED: { label: "已完成", tone: "completed", pulse: false },
  FAILED: { label: "失败", tone: "danger", pulse: false },
  CANCELLED: { label: "已取消", tone: "idle", pulse: false },
  REAPED: { label: "已回收", tone: "idle", pulse: false },
};

const KIND_LABEL: Record<AgentOsProcess["kind"], string> = {
  root: "Root",
  worker: "Worker",
  probe: "Probe",
  reviewer: "Reviewer",
};

export function isLiveProcessState(state: AgentOsProcess["state"]): boolean {
  return (
    state === "STARTING" ||
    state === "RUNNING" ||
    state === "PAUSED" ||
    state === "WAITING_APPROVAL" ||
    state === "WAITING_INPUT"
  );
}

function ProcessActionButtons(props: {
  readonly proc: AgentOsProcess;
  readonly busy: boolean;
  readonly messaging: boolean;
  readonly onToggleMsg: () => void;
  readonly onPause: () => void;
  readonly onResume: () => void;
  readonly onCancel: () => void;
  readonly onAttachCli: () => void;
  readonly onInspect: () => void;
}) {
  const { proc, busy } = props;
  const live = isLiveProcessState(proc.state);
  return (
    <div className="flex shrink-0 items-center gap-1">
      {proc.state === "RUNNING" && (
        <button
          type="button"
          disabled={busy}
          onClick={props.onPause}
          className="rounded px-1.5 py-0.5 text-3xs text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] disabled:opacity-40"
        >
          暂停
        </button>
      )}
      {proc.state === "PAUSED" && (
        <button
          type="button"
          disabled={busy}
          onClick={props.onResume}
          className="rounded px-1.5 py-0.5 text-3xs text-[var(--state-running)] hover:bg-[var(--bg-elevated)] disabled:opacity-40"
        >
          继续
        </button>
      )}
      {live && (
        <button
          type="button"
          disabled={busy}
          aria-pressed={props.messaging}
          onClick={props.onToggleMsg}
          className="rounded px-1.5 py-0.5 text-3xs text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] disabled:opacity-40"
        >
          纠偏
        </button>
      )}
      <button
        type="button"
        onClick={props.onAttachCli}
        className="rounded px-1.5 py-0.5 text-3xs text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
      >
        CLI
      </button>
      <button
        type="button"
        onClick={props.onInspect}
        className="rounded px-1.5 py-0.5 text-3xs text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
      >
        回看
      </button>
      {live && (
        <button
          type="button"
          disabled={busy}
          onClick={props.onCancel}
          className="rounded px-1.5 py-0.5 text-3xs text-[var(--state-danger)] hover:bg-[var(--cta-danger-bg)] disabled:opacity-40"
        >
          取消
        </button>
      )}
    </div>
  );
}

export function ProcessTreeRow(props: {
  readonly proc: AgentOsProcess;
  readonly busy: boolean;
  readonly onPause: (procId: string) => Promise<unknown>;
  readonly onResume: (procId: string) => Promise<unknown>;
  readonly onMessage: (procId: string, content: string) => Promise<unknown>;
  readonly onCancel: (procId: string) => Promise<unknown>;
  readonly onAttachCli: (procId: string) => void;
  readonly onInspectProcess: (procId: string) => void;
}) {
  const { proc, busy } = props;
  const [msgOpen, setMsgOpen] = useState(false);
  const [msgText, setMsgText] = useState("");
  const meta = PROC_STATE_META[proc.state];

  const sendIntervention = async (): Promise<void> => {
    const content = msgText.trim();
    if (!content || busy) return;
    setMsgText("");
    setMsgOpen(false);
    await props.onMessage(proc.process_id, content);
  };

  return (
    <li
      data-process-row={proc.process_id}
      className="rounded-lg px-2 py-1.5 hover:bg-[var(--bg-elevated)]/45"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <StatusDot
            tone={meta.tone}
            pulse={meta.pulse}
            sizeClass="h-1.5 w-1.5"
            label={meta.label}
          />
          <span className="shrink-0 rounded bg-[var(--bg-elevated)] px-1.5 py-0 font-mono text-3xs font-medium text-[var(--text-primary)]">
            {KIND_LABEL[proc.kind]}
          </span>
          <span className="truncate font-mono text-2xs text-[var(--text-secondary)]">
            {proc.process_id}
          </span>
          <span className="shrink-0 text-3xs text-[var(--text-muted)]">{meta.label}</span>
          {proc.generation > 1 && (
            <span className="shrink-0 font-mono text-3xs text-[var(--text-muted)]">
              G{proc.generation}
            </span>
          )}
        </div>
        <ProcessActionButtons
          proc={proc}
          busy={busy}
          messaging={msgOpen}
          onToggleMsg={() => setMsgOpen((v) => !v)}
          onPause={() => void props.onPause(proc.process_id)}
          onResume={() => void props.onResume(proc.process_id)}
          onCancel={() => void props.onCancel(proc.process_id)}
          onAttachCli={() => props.onAttachCli(proc.process_id)}
          onInspect={() => props.onInspectProcess(proc.process_id)}
        />
      </div>
      {msgOpen && (
        <div className="mt-1.5 flex items-center gap-1.5 pl-4">
          <input
            type="text"
            aria-label={`向 ${proc.process_id} 发送纠偏指令`}
            placeholder="输入单条纠偏指令，按 Enter 投递..."
            value={msgText}
            onChange={(e) => setMsgText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !isImeComposingKeyEvent(e)) {
                e.preventDefault();
                void sendIntervention();
              }
            }}
            className="min-w-0 flex-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 py-1 text-2xs text-[var(--text-primary)] focus:outline-none"
          />
          <button
            type="button"
            disabled={!msgText.trim() || busy}
            onClick={() => void sendIntervention()}
            className="rounded-md bg-[var(--cta-primary-bg)] px-2.5 py-1 text-3xs font-medium text-[var(--cta-primary-fg)] disabled:opacity-40"
          >
            发送
          </button>
        </div>
      )}
    </li>
  );
}
