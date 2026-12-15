import { useState } from "react";
import { ReviewVerdictSchema, type TranscriptEvent } from "../types/agentOs";
import { VerdictViewCard } from "./ChatVerdictCard";
import { ChevronIcon, FileIcon } from "./Icons";

export interface ChatTurnItemProps {
  readonly event: TranscriptEvent;
  readonly onInspectDiff?: () => void;
}

type Rec = Readonly<Record<string, unknown>>;

function asRecord(value: unknown): Rec {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Rec) : {};
}

function readStr(rec: Rec, ...keys: readonly string[]): string {
  for (const key of keys) {
    const v = rec[key];
    if (typeof v === "string" && v.trim().length > 0) return v;
  }
  return "";
}

function readNum(rec: Rec, key: string): number | null {
  const v = rec[key];
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function safePreview(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function ThinkingRow({ text }: { readonly text: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div data-chat-thinking="true" className="py-0.5">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="ui-transition inline-flex items-center gap-1 text-xs text-[var(--text-muted)] hover:text-[var(--text-secondary)]"
      >
        <ChevronIcon className={`h-3 w-3 transition-transform ${open ? "rotate-90" : ""}`} />
        <span>思考过程</span>
      </button>
      {open && (
        <p className="mt-1 whitespace-pre-wrap pl-4 text-xs leading-relaxed text-[var(--text-muted)]">
          {text}
        </p>
      )}
    </div>
  );
}

function ToolLineRow(props: {
  readonly kind: "tool_call" | "tool_result";
  readonly rec: Readonly<Record<string, unknown>>;
}) {
  const { kind, rec } = props;
  const [open, setOpen] = useState(false);
  const fallback = kind === "tool_call" ? "调用工具" : "工具返回";
  const name = readStr(rec, "name", "cmd", "command", "tool_name") || fallback;
  const isErr = rec.is_error === true || (typeof rec.exit_code === "number" && rec.exit_code !== 0);
  const marker = kind === "tool_call" ? "›" : isErr ? "✕" : "✓";

  return (
    <div data-chat-tool={kind} className="py-0.5">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="ui-transition flex w-full items-center gap-2 rounded-md px-1.5 py-0.5 text-left text-xs text-[var(--text-muted)] hover:bg-[var(--bg-elevated)]/50 hover:text-[var(--text-secondary)]"
      >
        <span className={isErr ? "text-[var(--state-danger)]" : "text-[var(--text-muted)]"}>
          {marker}
        </span>
        <span className="min-w-0 flex-1 truncate font-mono text-2xs">{name}</span>
      </button>
      {open && (
        <pre className="mt-1 max-h-40 overflow-auto rounded-lg bg-[var(--bg-card)]/70 px-2.5 py-2 font-mono text-2xs text-[var(--text-secondary)]">
          {safePreview(rec)}
        </pre>
      )}
    </div>
  );
}

function DiffFoldRow(props: {
  readonly rec: Readonly<Record<string, unknown>>;
  readonly onInspectDiff?: () => void;
}) {
  const { rec, onInspectDiff } = props;
  const [open, setOpen] = useState(false);
  const path = readStr(rec, "path", "file", "file_path") || "变更文件";
  const adds = readNum(rec, "additions");
  const dels = readNum(rec, "deletions");
  const patch = readStr(rec, "diff", "patch", "content");

  return (
    <div data-chat-diff-row="true" className="my-0.5">
      <div className="ui-transition flex h-7 items-center gap-2 rounded-md px-1.5 hover:bg-[var(--bg-elevated)]/60">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
          className="flex min-w-0 flex-1 items-center gap-1.5 text-left text-xs"
        >
          <ChevronIcon
            className={`h-3 w-3 text-[var(--text-muted)] transition-transform ${open ? "rotate-90" : ""}`}
          />
          <FileIcon className="h-3.5 w-3.5 text-[var(--text-muted)]" />
          <span className="truncate font-mono text-2xs text-[var(--text-primary)]">{path}</span>
        </button>
        {adds !== null && (
          <span className="font-mono text-3xs text-[var(--state-completed)]">+{adds}</span>
        )}
        {dels !== null && (
          <span className="font-mono text-3xs text-[var(--state-danger)]">-{dels}</span>
        )}
        {onInspectDiff && (
          <button
            type="button"
            onClick={onInspectDiff}
            className="text-3xs text-[var(--text-muted)] hover:text-[var(--text-primary)]"
          >
            检视 ↗
          </button>
        )}
      </div>
      {open && (
        <pre className="mt-1 max-h-48 overflow-auto rounded-lg bg-[var(--bg-card)]/80 px-2.5 py-2 font-mono text-2xs text-[var(--text-secondary)]">
          {patch || safePreview(rec)}
        </pre>
      )}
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

function UserBubble(props: {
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

function TextTurnBlock({ payload, rec }: { readonly payload: unknown; readonly rec: Rec }) {
  const text =
    typeof payload === "string"
      ? payload
      : readStr(rec, "text", "content", "message") || safePreview(payload);
  if (rec.role === "user") return <UserBubble text={text} />;
  return (
    <div
      data-chat-text="assistant"
      className="my-1.5 text-sm leading-relaxed text-[var(--text-primary)] whitespace-pre-wrap"
    >
      {text}
    </div>
  );
}

function formatStatusLabel(rec: Rec, fallback: string): string {
  const ev = readStr(rec, "event");
  const procId = readStr(rec, "process_id");
  if (ev === "process_paused") return procId ? `已暂停进程 ${procId}` : "已暂停进程";
  if (ev === "process_resumed") return procId ? `已恢复进程 ${procId}` : "已恢复进程";
  return readStr(rec, "message", "summary", "text", "content", "event", "type") || fallback;
}

function StatusTurnRow({ event, rec }: { readonly event: TranscriptEvent; readonly rec: Rec }) {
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
  const fallback = event.kind === "handoff" ? "Root 会话已无缝交接" : "状态更新";
  return <StatusDivider kind={event.kind} label={formatStatusLabel(rec, fallback)} />;
}

export function ChatTurnItem({ event, onInspectDiff }: ChatTurnItemProps) {
  const rec = asRecord(event.payload);
  switch (event.kind) {
    case "thinking":
      return (
        <ThinkingRow
          text={readStr(rec, "text", "thinking", "content") || safePreview(event.payload)}
        />
      );
    case "tool_call":
    case "tool_result":
      return <ToolLineRow kind={event.kind} rec={rec} />;
    case "diff":
      return <DiffFoldRow rec={rec} onInspectDiff={onInspectDiff} />;
    case "verdict": {
      const parsed = ReviewVerdictSchema.safeParse(event.payload);
      if (parsed.success) return <VerdictViewCard verdict={parsed.data} />;
      return <TextTurnBlock payload={event.payload} rec={rec} />;
    }
    case "status":
    case "handoff":
      return <StatusTurnRow event={event} rec={rec} />;
    default:
      return <TextTurnBlock payload={event.payload} rec={rec} />;
  }
}
