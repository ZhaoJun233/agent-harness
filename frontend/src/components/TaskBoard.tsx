import { useState } from "react";
import type { TaskSpec, TaskStatus } from "../types/protocol";
import { TaskCard } from "./TaskCard";

interface TaskBoardProps {
  readonly tasks: readonly TaskSpec[];
  readonly busyKeys: ReadonlySet<string>;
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

export function TaskBoard({
  tasks,
  busyKeys,
  onNewTask,
  onDeleteTask,
  onRetryTask,
  onInspectTask,
}: TaskBoardProps) {
  const [filter, setFilter] = useState<FilterKind>("ALL");
  const filtered = tasks.filter((item) => matchesFilter(item, filter));

  return (
    <aside className="flex h-full w-80 shrink-0 flex-col border-r border-slate-800 bg-slate-950/70">
      <div className="flex items-center justify-between border-b border-slate-800 px-3.5 py-2.5">
        <span className="text-xs font-semibold text-slate-200">任务看板 ({tasks.length})</span>
        <button
          type="button"
          onClick={onNewTask}
          className="rounded bg-slate-800 px-2 py-1 text-[11px] text-sky-300 hover:bg-slate-700"
        >
          + 添加
        </button>
      </div>

      <div className="flex gap-1 border-b border-slate-800/80 px-3 py-2 text-[11px]">
        {(
          [
            { id: "ALL", label: "全部" },
            { id: "ACTIVE", label: "进行中" },
            { id: "COMPLETED", label: "已完成" },
            { id: "FAILED", label: "失败" },
          ] as const
        ).map((tab) => (
          <button
            key={tab.id}
            type="button"
            onClick={() => setFilter(tab.id)}
            className={`rounded-md px-2 py-1 transition ${
              filter === tab.id
                ? "bg-sky-600/25 font-medium text-sky-200"
                : "text-slate-400 hover:bg-slate-900 hover:text-slate-200"
            }`}
          >
            {tab.label}
          </button>
        ))}
      </div>

      <div className="flex-1 space-y-2.5 overflow-y-auto p-3">
        {filtered.map((task) => (
          <TaskCard
            key={task.task_id}
            task={task}
            busy={busyKeys.has(`delete-${task.task_id}`) || busyKeys.has(`retry-${task.task_id}`)}
            onDelete={onDeleteTask}
            onRetry={onRetryTask}
            onInspect={onInspectTask}
          />
        ))}
        {filtered.length === 0 && (
          <div className="rounded-xl border border-dashed border-slate-800 p-6 text-center text-xs text-slate-500">
            暂无匹配任务，点击右上角「+ 新建任务」加入队列。
          </div>
        )}
      </div>
    </aside>
  );
}
