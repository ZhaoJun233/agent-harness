import { useAuditTimeline, type useWorktreesAudit } from "../hooks/useWorktreesAudit";
import { AuditAction, type AuditEvent, AuditResult } from "../types/worktreesAudit";
import { BorderlessSelect } from "./BorderlessSelect";

const messages = {
  missing: "尚无审计库（missing）。",
  busy: "审计库正忙（busy），请稍后重试。",
  error: "审计记录读取异常，请检查审计库或守护进程。",
  loading: "正在读取审计记录…",
  ok: "",
};
const tone = { approved: "ok", pending: "warning", denied: "danger", reused: "info", stopped: "" };
const columns = [
  "utc_ms",
  "event_id",
  "correlation_id",
  "action",
  "result",
  "reason_code",
  "reuse_scope",
] as const;

function AuditRow({
  event,
  linked,
  onLink,
}: {
  readonly event: AuditEvent;
  readonly linked: boolean;
  readonly onLink: () => void;
}) {
  return (
    <tr data-selected={linked}>
      <td title={new Date(event.utc_ms).toLocaleString()}>{event.utc_ms}</td>
      <td>
        <code className="audit-id" title={event.event_id}>
          {event.event_id.slice(0, 10)}…
        </code>
      </td>
      <td>
        <button
          type="button"
          className="link audit-id"
          title={event.correlation_id}
          aria-label={`关联 ${event.correlation_id}`}
          aria-pressed={linked}
          onClick={onLink}
        >
          #{event.correlation_id.slice(0, 10)}…
        </button>
      </td>
      <td>{event.action}</td>
      <td>
        <span className={`badge ${tone[event.result]}`}>{event.result}</span>
      </td>
      <td>{event.reason_code}</td>
      <td>{event.reuse_scope}</td>
    </tr>
  );
}

export function AuditTimelineSection({ api }: Pick<ReturnType<typeof useWorktreesAudit>, "api">) {
  const { events, status, filter, more, reload, next, change } = useAuditTimeline(api);
  const failed = status === "busy" || status === "error";
  const correlation = filter.correlation_id;
  return (
    <section aria-label="本机全局安全审计">
      <h2>
        本机全局审批 / 停止记录 <small>audit.db · 7 天滚动 · 7 列只读 · no-store · 零原文</small>
      </h2>
      <p>
        审计没有工作区字段，不能按仓库筛选。denied 包含取消和失活，不等同于策略硬拒绝。选择关联 ID
        仅串联现有记录。
      </p>
      <div className="secondary-tools">
        <div className="segments">
          <button
            type="button"
            aria-pressed={!filter.result}
            onClick={() => change({ result: undefined })}
          >
            全部
          </button>
          {AuditResult.options.map((value) => (
            <button
              type="button"
              key={value}
              aria-pressed={filter.result === value}
              onClick={() => change({ result: value })}
            >
              {value}
            </button>
          ))}
        </div>
        <BorderlessSelect
          ariaLabel="按审计动作筛选"
          value={filter.action ?? ""}
          options={[
            { value: "", label: "全部动作" },
            ...AuditAction.options.map((action) => ({ value: action, label: action })),
          ]}
          onChange={(next) => change({ action: next ? AuditAction.parse(next) : undefined })}
          className="bg-[var(--bg-elevated)] px-2.5 py-1 text-xs text-[var(--text-primary)]"
        />
        <button type="button" onClick={reload}>
          刷新审计
        </button>
        {correlation && (
          <button type="button" onClick={() => change({ correlation_id: undefined })}>
            清除关联 #{correlation}
          </button>
        )}
      </div>
      <div className="secondary-table">
        <table aria-label="审计事件" className="font-mono">
          <thead>
            <tr>
              {columns.map((column) => (
                <th key={column}>{column}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {events.map((event) => (
              <AuditRow
                key={event.event_id}
                event={event}
                linked={correlation === event.correlation_id}
                onLink={() =>
                  change({ correlation_id: correlation ? undefined : event.correlation_id })
                }
              />
            ))}
          </tbody>
        </table>
      </div>
      {status !== "ok" && (
        <div className="setting-row" role={failed ? "alert" : "status"}>
          {messages[status]}
          {failed && (
            <button type="button" onClick={next}>
              重试
            </button>
          )}
        </div>
      )}
      {status === "ok" && !events.length && <p role="status">暂无匹配的审计记录。</p>}
      {status === "ok" && more && (
        <button type="button" className="mt-3" onClick={next}>
          加载更多
        </button>
      )}
    </section>
  );
}
