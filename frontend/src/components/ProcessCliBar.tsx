import { useState } from "react";
import { isImeComposingKeyEvent } from "../hooks/useKeymap";
import type { AgentOsProcess } from "../types/agentOs";

export interface ProcessCliBarProps {
  readonly processId: string;
  readonly process?: AgentOsProcess | null;
  readonly onSendMessage?: (procId: string, content: string) => Promise<unknown>;
}

const LIVE_STATES = new Set<AgentOsProcess["state"]>([
  "STARTING",
  "RUNNING",
  "PAUSED",
  "WAITING_APPROVAL",
  "WAITING_INPUT",
]);

function describeDeliverability(process?: AgentOsProcess | null): {
  readonly canMessage: boolean;
  readonly label: string;
} {
  if (!process) {
    return { canMessage: false, label: "进程状态未知，暂不可投递纠偏" };
  }
  if (!LIVE_STATES.has(process.state)) {
    return { canMessage: false, label: `进程已结束（${process.state}），不可投递纠偏` };
  }
  if (process.state === "WAITING_INPUT") {
    return { canMessage: true, label: "等待输入 · 可投递纠偏" };
  }
  if (process.state === "PAUSED") {
    return { canMessage: true, label: "已暂停 · 可投递纠偏" };
  }
  if (process.state === "WAITING_APPROVAL") {
    return { canMessage: true, label: "等待审批 · 可投递纠偏" };
  }
  if (process.kind === "root") {
    if (process.state === "STARTING") {
      return { canMessage: false, label: "Root 启动中（等待空闲后可投递）" };
    }
    return { canMessage: false, label: "本轮运行中（忙态不可投递，等待空闲）" };
  }
  if (process.state === "STARTING") {
    return { canMessage: false, label: "进程启动中，暂不可投递纠偏" };
  }
  return { canMessage: true, label: "持续流运行中 · 可投递纠偏" };
}

export function ProcessCliBar({ processId, process, onSendMessage }: ProcessCliBarProps) {
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const status = describeDeliverability(process);
  const disabled = !status.canMessage || !onSendMessage || sending;

  const submit = async (): Promise<void> => {
    const trimmed = text.trim();
    if (!trimmed || disabled) return;
    setSending(true);
    setFeedback(null);
    try {
      const res = await onSendMessage(processId, trimmed);
      if (res === null || res === false) {
        setFeedback("纠偏投递失败，请检查进程是否仍在运行或正在执行当前轮次。");
      } else {
        setText("");
      }
    } catch {
      setFeedback("纠偏投递失败，请稍后重试。");
    } finally {
      setSending(false);
    }
  };

  return (
    <div
      data-process-cli-bar="true"
      data-deliverable={status.canMessage ? "true" : "false"}
      className="shrink-0 border-t border-[var(--border-hairline)] bg-[var(--bg-chrome)] px-2.5 py-1.5 text-2xs"
    >
      <div className="mb-1 flex items-center justify-between gap-2 text-3xs text-[var(--text-muted)]">
        <span>只读终端（支持选中复制）· 单进程纠偏</span>
        <span
          data-process-deliverability="true"
          className={
            status.canMessage
              ? "font-medium text-[var(--state-completed)]"
              : "font-medium text-[var(--state-warning)]"
          }
        >
          {status.label}
        </span>
      </div>
      <div className="flex items-center gap-1.5">
        <input
          type="text"
          aria-label={`向 ${processId} 发送单进程纠偏消息`}
          value={text}
          disabled={disabled}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !isImeComposingKeyEvent(e)) {
              e.preventDefault();
              void submit();
            }
          }}
          placeholder={
            status.canMessage ? `向 ${processId} 发送纠偏指令...` : "当前进程不可接受纠偏消息"
          }
          className="min-w-0 flex-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 py-1 text-2xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none disabled:opacity-50"
        />
        <button
          type="button"
          data-process-cli-send="true"
          disabled={disabled || !text.trim()}
          onClick={() => void submit()}
          className="ui-transition shrink-0 rounded-md bg-[var(--cta-primary-bg)] px-2.5 py-1 text-2xs font-medium text-[var(--cta-primary-fg)] hover:opacity-90 disabled:opacity-45"
        >
          {sending ? "发送中..." : "发送纠偏"}
        </button>
      </div>
      {feedback && (
        <p role="alert" className="mt-1 text-3xs text-[var(--state-danger)]">
          {feedback}
        </p>
      )}
    </div>
  );
}
