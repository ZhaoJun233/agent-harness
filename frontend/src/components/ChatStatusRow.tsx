import { useState } from "react";
import type { TranscriptEvent } from "../types/agentOs";
import { ChevronIcon } from "./Icons";

export type TranscriptRecord = Readonly<Record<string, unknown>>;

export function asRecord(value: unknown): TranscriptRecord {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as TranscriptRecord)
    : {};
}

export function readStr(rec: TranscriptRecord, ...keys: readonly string[]): string {
  for (const key of keys) {
    const v = rec[key];
    if (typeof v === "string" && v.trim().length > 0) return v;
  }
  return "";
}

export function readNum(rec: TranscriptRecord, key: string): number | null {
  const v = rec[key];
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

export function safePreview(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function formatStatusLabel(rec: TranscriptRecord, fallback: string): string {
  const ev = readStr(rec, "event");
  const procId = readStr(rec, "process_id");
  if (ev === "process_paused") return procId ? `已暂停进程 ${procId}` : "已暂停进程";
  if (ev === "process_resumed") return procId ? `已恢复进程 ${procId}` : "已恢复进程";
  if (ev === "turn_completed") {
    const execSeq = readNum(rec, "exec_seq");
    return execSeq !== null ? `第 ${execSeq} 轮已完成` : "本轮已完成";
  }
  return readStr(rec, "message", "summary", "text", "content", "event", "type") || fallback;
}

export function UserBubble(props: {
  readonly text: string;
  readonly targetProcessId?: string;
  readonly kind?: "user" | "process_message";
}) {
  return (
    <div data-chat-text={props.kind ?? "user"} className="my-2 flex justify-end">
      <div className="max-w-[85%] rounded-2xl bg-[var(--bg-elevated)] px-3.5 py-2 text-sm leading-relaxed text-[var(--text-primary)] whitespace-pre-wrap">
        {props.targetProcessId && (
          <div className="mb-1 font-mono text-3xs text-[var(--text-muted)]">
            ↪ 纠偏进程 {props.targetProcessId}
          </div>
        )}
        {props.text}
      </div>
    </div>
  );
}

function StatusDivider({ kind, label }: { readonly kind: string; readonly label: string }) {
  return (
    <div
      data-chat-status={kind}
      className="my-2 flex items-center gap-3 text-3xs text-[var(--text-muted)]"
    >
      <span className="h-px flex-1 bg-[var(--border-hairline)]" />
      <span className="shrink-0">{label}</span>
      <span className="h-px flex-1 bg-[var(--border-hairline)]" />
    </div>
  );
}

function ProcessStderrStrip({ rec }: { readonly rec: TranscriptRecord }) {
  const [open, setOpen] = useState(false);
  const category = readStr(rec, "category") || "stderr";
  const summary = readStr(rec, "summary", "message", "text") || "进程输出了标准错误摘要";
  const truncated = rec.truncated === true;

  return (
    <div
      data-chat-stderr="true"
      className="my-1.5 rounded-lg border border-amber-500/30 bg-amber-500/8 px-2.5 py-1.5 text-2xs"
    >
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center gap-2 text-left text-[var(--state-warning)]"
      >
        <ChevronIcon
          className={`h-3 w-3 shrink-0 transition-transform ${open ? "rotate-90" : ""}`}
        />
        <span className="shrink-0 rounded bg-amber-500/15 px-1.5 py-0.5 font-mono text-3xs">
          stderr · {category}
        </span>
        <span className="min-w-0 flex-1 truncate text-[var(--text-secondary)]">{summary}</span>
        {truncated && (
          <span className="shrink-0 font-mono text-3xs text-[var(--text-muted)]">已截断</span>
        )}
      </button>
      {open && (
        <pre className="mt-1.5 max-h-40 overflow-auto whitespace-pre-wrap break-words rounded bg-[var(--bg-canvas)]/80 px-2 py-1.5 font-mono text-2xs text-[var(--text-secondary)]">
          {summary}
        </pre>
      )}
    </div>
  );
}

export function StatusTurnRow({
  event,
  rec,
}: {
  readonly event: TranscriptEvent;
  readonly rec: TranscriptRecord;
}) {
  const evName = readStr(rec, "event");
  if (evName === "user_message" || evName === "process_message") {
    const targetProc =
      evName === "process_message" ? readStr(rec, "process_id") || event.process_id : undefined;
    return (
      <UserBubble
        kind={evName === "process_message" ? "process_message" : "user"}
        targetProcessId={targetProc}
        text={readStr(rec, "content", "text", "message") || safePreview(rec)}
      />
    );
  }
  if (evName === "process_stderr") {
    return <ProcessStderrStrip rec={rec} />;
  }
  if (evName === "turn_completed") {
    return <StatusDivider kind="turn_completed" label={formatStatusLabel(rec, "本轮已完成")} />;
  }
  const fallback = event.kind === "handoff" ? "Root 会话已无缝交接" : "状态更新";
  return <StatusDivider kind={event.kind} label={formatStatusLabel(rec, fallback)} />;
}
