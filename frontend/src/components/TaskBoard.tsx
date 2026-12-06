import { useState } from "react";
import type { TaskSpec, TaskStatus } from "../types/protocol";
import { makeBusyKey } from "../types/workspaces";
import { ChevronIcon } from "./Icons";
import { TaskCard } from "./TaskCard";

interface TaskBoardProps {
  readonly workspaceId?: string | null;
  readonly tasks: readonly TaskSpec[];
  readonly busyKeys: ReadonlySet<string>;
  readonly expanded?: boolean;
  readonly agentAliases?: Readonly<Record<string, string>>;
  readonly focusedAgentId?: string;
  readonly onToggleExpand?: () => void;
  readonly onFocusAgent?: (agentId: string) => void;
  readonly onNewTask: () => void;
  readonly onDeleteTask: (taskId: string) => void;
  readonly onRetryTask: (task: TaskSpec) => void;
  readonly onInspectTask: (task: TaskSpec) => void;
}

type FilterKind = "ALL" | "ACTIVE" | "COMPLETED" | "FAILED";

const ACTIVE_SET = new Set<TaskStatus>(["PENDING", "RUNNING", "WAITING_APPROVAL", "VERIFYING"]);

function matchesFilter(task: TaskSpec, filter: FilterKind): boolean {
  if (filter === "ALL") return true;
  if (filter === "ACTIVE") return ACTIVE_SET.has(task.status);
  return task.status === filter;
}

export function TaskBoard(props: TaskBoardProps) {
  const { tasks, busyKeys, expanded = true, agentAliases, focusedAgentId } = props;
  const [filter, setFilter] = useState<FilterKind>("ALL");
  const filtered = tasks.filter((item) => matchesFilter(item, filter));
  const counts: Record<FilterKind, number> = {
    ALL: tasks.length,
    ACTIVE: tasks.filter((t) => ACTIVE_SET.has(t.status)).length,
    COMPLETED: tasks.filter((t) => t.status === "COMPLETED").length,
    FAILED: tasks.filter((t) => t.status === "FAILED").length,
  };

  return (
    <section className={expanded ? "flex min-h-0 flex-1 flex-col" : "flex shrink-0 flex-col"}>
      <div className="flex items-center justify-between border-b border-[var(--border-hairline)] px-3 py-2">
        <button
          type="button"
          onClick={props.onToggleExpand}
          className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]"
        >
          {props.onToggleExpand && (
            <ChevronIcon
              className={`h-3 w-3 text-[var(--text-muted)] transition-transform ${
                expanded ? "rotate-90" : ""
              }`}
            />
          )}
          <span>任务队列</span>
          <span className="font-mono text-3xs text-[var(--text-muted)] tabular-nums">
            ({tasks.length})
          </span>
        </button>

        <button
          type="button"
          onClick={props.onNewTask}
          className="rounded-md bg-[var(--cta-primary-bg)] px-2 py-0.5 text-2xs font-medium text-[var(--cta-primary-fg)] transition hover:opacity-90"
        >
          + 新建任务
        </button>
      </div>

      {expanded && (
        <>
          <div className="flex gap-1 border-b border-[var(--border-hairline)] px-2.5 py-1.5 text-2xs">
            {(
              [
                { id: "ALL", label: "全部" },
                { id: "ACTIVE", label: "运行中" },
                { id: "COMPLETED", label: "已完成" },
                { id: "FAILED", label: "失败" },
              ] as const
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => setFilter(tab.id)}
                className={`rounded-md px-1.5 py-0.5 tabular-nums transition ${
                  filter === tab.id
                    ? "bg-[var(--bg-elevated)] font-semibold text-[var(--text-primary)]"
                    : "text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
                }`}
              >
                {`${tab.label} ${counts[tab.id]}`}
              </button>
            ))}
          </div>

          <div className="flex-1 space-y-2 overflow-y-auto p-2.5">
            {filtered.map((task) => (
              <TaskCard
                key={task.task_id}
                task={task}
                busy={
                  busyKeys.has(`delete-${task.task_id}`) ||
                  busyKeys.has(`retry-${task.task_id}`) ||
                  (props.workspaceId !== undefined &&
                    props.workspaceId !== null &&
                    (busyKeys.has(makeBusyKey(props.workspaceId, `delete-${task.task_id}`)) ||
                      busyKeys.has(makeBusyKey(props.workspaceId, `retry-${task.task_id}`))))
                }
                agentAliases={agentAliases}
                focusedAgentId={focusedAgentId}
                onFocusAgent={props.onFocusAgent}
                onDelete={props.onDeleteTask}
                onRetry={props.onRetryTask}
                onInspect={props.onInspectTask}
              />
            ))}
            {filtered.length === 0 && (
              <div className="rounded-xl border border-dashed border-[var(--border-subtle)] p-5 text-center text-xs leading-relaxed text-[var(--text-muted)]">
                暂无匹配任务，点击右上角
                <span className="whitespace-nowrap">「+ 新建任务」</span>
                加入队列。
              </div>
            )}
          </div>
        </>
      )}
    </section>
  );
}
