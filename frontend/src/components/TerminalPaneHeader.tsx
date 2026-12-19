import { isAgentOsProcessId } from "../hooks/agentOsTerminalSlot";
import { resolveAgentDisplayName } from "../hooks/useAgentAliases";
import { isSlotBusy } from "../hooks/useWorkbenchLayout";
import type { AgentSlotState, WsConnectionState } from "../types/protocol";
import { AGENT_STATUS_META } from "../types/statusMeta";
import { CloseIcon, MaximizeIcon } from "./Icons";
import { InlineRenameInput } from "./InlineRenameInput";
import { ManualReview } from "./ManualReview";
import { StatusDot } from "./StatusDot";

export interface TerminalPaneHeaderProps {
  readonly workspaceId: string;
  readonly slot: AgentSlotState;
  readonly displayName?: string;
  readonly isAlias?: boolean;
  readonly isFocused: boolean;
  readonly isExpanded: boolean;
  readonly editing: boolean;
  readonly busy: boolean;
  readonly canStart: boolean;
  readonly wsStatus: WsConnectionState;
  readonly onClear: () => void;
  readonly onToggleExpand: (agentId: string) => void;
  readonly onStartRename: (agentId: string) => void;
  readonly onCommitRename: (agentId: string, nextName: string) => void;
  readonly onCancelRename: () => void;
  readonly onStartManual: (agentId: string) => void;
  readonly onKill: (agentId: string) => void;
  readonly onInspect: (slot: AgentSlotState) => void;
  readonly onInspectProcess?: (procId: string) => void;
  readonly onClose?: (agentId: string) => void;
}

function PaneHeaderActions(opts: {
  readonly props: TerminalPaneHeaderProps;
  readonly title: string;
  readonly running: boolean;
  readonly isProc: boolean;
}) {
  const { props, title, running, isProc } = opts;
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
        onClick={props.onClear}
        className="ui-transition rounded px-1.5 py-0.5 text-2xs text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
      >
        清屏
      </button>
      {isProc ? (
        <button
          type="button"
          data-process-review-btn="true"
          title="在 Process Inspector 中回看进程日志与裁决"
          disabled={!props.onInspectProcess}
          onClick={() => props.onInspectProcess?.(slot.agent_id)}
          className="ui-transition rounded px-1.5 py-0.5 text-2xs text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] disabled:opacity-45"
        >
          回看
        </button>
      ) : (
        <ManualReview workspaceId={props.workspaceId} agentId={slot.agent_id} />
      )}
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
          {isProc ? "停止" : "强杀"}
        </button>
      ) : (
        !isProc && (
          <button
            type="button"
            disabled={busy || !canStart}
            onClick={() => props.onStartManual(slot.agent_id)}
            className="ui-transition rounded bg-[var(--cta-primary-bg)] px-2 py-0.5 text-2xs font-semibold text-[var(--cta-primary-fg)] hover:opacity-90 disabled:opacity-45"
          >
            启动
          </button>
        )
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

export function TerminalPaneHeader(props: TerminalPaneHeaderProps) {
  const { slot, isAlias, editing, isFocused, wsStatus } = props;
  const title = props.displayName ?? resolveAgentDisplayName(slot.agent_id);
  const meta = AGENT_STATUS_META[slot.status];
  const running = isSlotBusy(slot);
  const isProc = isAgentOsProcessId(slot.agent_id);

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
            title={isProc ? title : `${title}（双击重命名）`}
            onDoubleClick={() => {
              if (!isProc) props.onStartRename(slot.agent_id);
            }}
            className="min-w-[7ch] truncate text-left font-mono text-xs font-semibold text-[var(--text-primary)]"
          >
            {title}
          </button>
        )}
        <span className="truncate rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 text-2xs text-[var(--text-secondary)]">
          {slot.preset_id}
        </span>
        {isProc && (
          <span className="shrink-0 rounded bg-amber-500/12 px-1.5 py-0.5 text-3xs text-[var(--state-warning)]">
            只读
          </span>
        )}
        {slot.current_task_id && (
          <span className="hidden shrink-0 rounded bg-sky-500/12 px-1.5 py-0.5 font-mono text-2xs text-[var(--state-running)] @[28rem]:inline">
            #{slot.current_task_id.slice(0, 8)}
          </span>
        )}
        {wsStatus !== "open" && (
          <span className="shrink-0 text-2xs text-[var(--state-warning)]">WS:{wsStatus}</span>
        )}
      </div>

      <PaneHeaderActions props={props} title={title} running={running} isProc={isProc} />
    </div>
  );
}
