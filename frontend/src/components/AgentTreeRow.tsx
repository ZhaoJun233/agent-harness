import { resolveAgentDisplayName } from "../hooks/useAgentAliases";
import { isSlotBusy } from "../hooks/useWorkbenchLayout";
import type { AgentSlotState, TaskSpec } from "../types/protocol";
import { AGENT_STATUS_META, type StatusMetaEntry } from "../types/statusMeta";
import { AgentBrandIcon } from "./AgentBrandIcon";
import { ChevronIcon, MoreIcon } from "./Icons";
import { InlineRenameInput } from "./InlineRenameInput";
import { StatusDot } from "./StatusDot";

export interface AgentTreeRowProps {
  readonly slot: AgentSlotState;
  readonly task: TaskSpec | null;
  readonly aliases: Readonly<Record<string, string>>;
  readonly focused: boolean;
  readonly expanded: boolean;
  readonly editing: boolean;
  readonly busy: boolean;
  readonly canStart: boolean;
  readonly backgroundRunning?: boolean;
  readonly onFocus: (agentId: string) => void;
  readonly onToggleExpand: (agentId: string) => void;
  readonly onStartRename: (agentId: string) => void;
  readonly onCommitRename: (agentId: string, nextName: string) => void;
  readonly onCancelRename: () => void;
  readonly onOpenMenu: (agentId: string, x: number, y: number) => void;
  readonly onBrowseFiles: (slot: AgentSlotState) => void;
  readonly onInspectDiff: (slot: AgentSlotState) => void;
  readonly onStart: (agentId: string) => void;
  readonly onKill: (agentId: string) => void;
}

function AgentExpandedDetail(opts: {
  readonly props: AgentTreeRowProps;
  readonly meta: StatusMetaEntry;
}) {
  const { props, meta } = opts;
  const { slot, task } = props;
  const running = isSlotBusy(slot);

  return (
    <div className="space-y-1.5 border-t border-[var(--border-hairline)] px-2.5 py-2 text-2xs">
      <div className="flex items-center justify-between gap-2 text-[var(--text-secondary)]">
        <span className="truncate font-mono">
          {slot.worktree_id ? `隔离区 ${slot.worktree_id}` : "主工作区直连"}
        </span>
        <span className={`shrink-0 rounded px-1.5 py-0.5 text-3xs ${meta.badgeStyle}`}>
          {meta.label}
        </span>
      </div>
      <p className="truncate text-[var(--text-muted)]">
        {task ? `当前任务：${task.title}` : "空闲待命（可直接启动或等待派单）"}
      </p>
      <div className="flex flex-wrap items-center gap-1 pt-0.5">
        <button
          type="button"
          onClick={() => props.onBrowseFiles(slot)}
          className="rounded border border-[var(--border-subtle)] px-1.5 py-0.5 text-3xs text-[var(--text-secondary)] hover:bg-[var(--bg-card)] hover:text-[var(--text-primary)]"
        >
          文件
        </button>
        {(slot.worktree_id || slot.current_task_id) && (
          <button
            type="button"
            onClick={() => props.onInspectDiff(slot)}
            className="rounded border border-[var(--border-subtle)] px-1.5 py-0.5 text-3xs text-[var(--text-secondary)] hover:bg-[var(--bg-card)] hover:text-[var(--text-primary)]"
          >
            Diff
          </button>
        )}
        {running ? (
          <button
            type="button"
            disabled={props.busy}
            onClick={() => props.onKill(slot.agent_id)}
            className="ml-auto rounded border border-rose-500/40 bg-[var(--cta-danger-bg)] px-1.5 py-0.5 text-3xs font-medium text-[var(--state-danger)] disabled:opacity-45"
          >
            强杀
          </button>
        ) : (
          <button
            type="button"
            disabled={props.busy || !props.canStart}
            onClick={() => props.onStart(slot.agent_id)}
            className="ml-auto rounded border border-[var(--border-subtle)] px-1.5 py-0.5 text-3xs text-[var(--text-primary)] hover:bg-[var(--bg-card)] disabled:opacity-45"
          >
            启动
          </button>
        )}
      </div>
    </div>
  );
}

export function AgentTreeRow(props: AgentTreeRowProps) {
  const { slot, aliases, focused, expanded, editing } = props;
  const displayName = resolveAgentDisplayName(slot.agent_id, aliases);
  const hasAlias = Boolean(aliases[slot.agent_id]);
  const meta = AGENT_STATUS_META[slot.status];

  return (
    <div
      className={`rounded-lg border transition ${
        focused
          ? "border-[var(--state-running)] bg-[var(--bg-elevated)]"
          : "border-transparent hover:bg-[var(--bg-elevated)]/70"
      }`}
    >
      <div
        role="treeitem"
        aria-selected={focused}
        aria-expanded={expanded}
        tabIndex={0}
        onFocus={() => props.onFocus(slot.agent_id)}
        onClick={() => props.onFocus(slot.agent_id)}
        onDoubleClick={() => props.onStartRename(slot.agent_id)}
        onContextMenu={(e) => {
          e.preventDefault();
          props.onFocus(slot.agent_id);
          props.onOpenMenu(slot.agent_id, e.clientX, e.clientY);
        }}
        onKeyDown={(e) => {
          if (e.key === "F2" && !editing) {
            e.preventDefault();
            e.stopPropagation();
            props.onStartRename(slot.agent_id);
          }
        }}
        className="flex cursor-pointer items-center gap-1.5 px-1.5 py-1.5"
      >
        <button
          type="button"
          aria-label={expanded ? `折叠 ${displayName}` : `展开 ${displayName}`}
          onClick={(e) => {
            e.stopPropagation();
            props.onToggleExpand(slot.agent_id);
          }}
          className="rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-card)] hover:text-[var(--text-primary)]"
        >
          <ChevronIcon className={`h-3 w-3 transition-transform ${expanded ? "rotate-90" : ""}`} />
        </button>

        <StatusDot tone={meta.tone} pulse={meta.pulse} label={meta.label} />
        <AgentBrandIcon presetId={slot.preset_id} size={13} />

        {editing ? (
          <InlineRenameInput
            initialValue={hasAlias ? displayName : ""}
            placeholder={slot.agent_id}
            onCommit={(val) => props.onCommitRename(slot.agent_id, val)}
            onCancel={props.onCancelRename}
            className="flex-1"
          />
        ) : (
          <div className="flex min-w-0 flex-1 items-baseline gap-1.5">
            <span
              title={`${displayName}（双击或按 F2 重命名）`}
              className="truncate text-xs font-medium text-[var(--text-primary)]"
            >
              {displayName}
            </span>
            <span className="shrink-0 font-mono text-3xs text-[var(--text-muted)]">
              {hasAlias ? slot.agent_id : slot.preset_id}
            </span>
            {props.backgroundRunning && (
              <span
                data-background-running="true"
                title="终端在后台运行，点击唤回画布"
                className="shrink-0 rounded bg-amber-500/15 px-1 py-0.5 text-3xs font-medium text-[var(--state-warning)]"
              >
                后台运行
              </span>
            )}
          </div>
        )}

        <button
          type="button"
          aria-label={`${displayName} 更多操作`}
          onClick={(e) => {
            e.stopPropagation();
            const rect = e.currentTarget.getBoundingClientRect();
            props.onFocus(slot.agent_id);
            props.onOpenMenu(slot.agent_id, rect.right, rect.bottom + 4);
          }}
          className="rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-card)] hover:text-[var(--text-primary)]"
        >
          <MoreIcon className="h-3.5 w-3.5" />
        </button>
      </div>

      {expanded && <AgentExpandedDetail props={props} meta={meta} />}
    </div>
  );
}
