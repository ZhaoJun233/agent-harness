import { useEffect, useState } from "react";
import type { TaskSpec } from "../types/protocol";

export type TaskFormMode =
  | { readonly kind: "create" }
  | { readonly kind: "retry"; readonly task: TaskSpec };

interface TaskFormModalProps {
  readonly mode: TaskFormMode | null;
  readonly existingTasks: readonly TaskSpec[];
  readonly submitting: boolean;
  readonly onSubmitCreate: (payload: {
    readonly title: string;
    readonly prompt: string;
    readonly verify_cmd: string | null;
    readonly depends_on: readonly string[];
  }) => Promise<void>;
  readonly onSubmitRetry: (
    taskId: string,
    payload: { readonly prompt: string | null; readonly verify_cmd: string | null },
  ) => Promise<void>;
  readonly onClose: () => void;
}

export function TaskFormModal({
  mode,
  existingTasks,
  submitting,
  onSubmitCreate,
  onSubmitRetry,
  onClose,
}: TaskFormModalProps) {
  const [title, setTitle] = useState("");
  const [prompt, setPrompt] = useState("");
  const [verifyCmd, setVerifyCmd] = useState("");
  const [dependsOn, setDependsOn] = useState<string[]>([]);

  useEffect(() => {
    if (!mode) return;
    if (mode.kind === "retry") {
      setTitle(mode.task.title);
      setPrompt(mode.task.prompt);
      setVerifyCmd(mode.task.verify_cmd ?? "");
      setDependsOn([...mode.task.depends_on]);
    } else {
      setTitle("");
      setPrompt("");
      setVerifyCmd("");
      setDependsOn([]);
    }
  }, [mode]);

  if (!mode) return null;

  const isRetry = mode.kind === "retry";
  const canSubmit = !submitting && prompt.trim().length > 0 && (isRetry || title.trim().length > 0);

  const toggleDep = (taskId: string): void => {
    setDependsOn((prev) =>
      prev.includes(taskId) ? prev.filter((id) => id !== taskId) : [...prev, taskId],
    );
  };

  const handleSubmit = (e: React.FormEvent): void => {
    e.preventDefault();
    if (!canSubmit) return;
    const trimmedVerify = verifyCmd.trim();
    if (mode.kind === "retry") {
      void onSubmitRetry(mode.task.task_id, {
        prompt: prompt.trim(),
        verify_cmd: trimmedVerify.length > 0 ? trimmedVerify : null,
      });
      return;
    }
    const liveIds = new Set(existingTasks.map((item) => item.task_id));
    void onSubmitCreate({
      title: title.trim(),
      prompt: prompt.trim(),
      verify_cmd: trimmedVerify.length > 0 ? trimmedVerify : null,
      depends_on: dependsOn.filter((id) => liveIds.has(id)),
    });
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-xs">
      <form
        onSubmit={handleSubmit}
        className="w-full max-w-xl rounded-2xl border border-slate-700 bg-slate-900 p-5 shadow-2xl"
      >
        <h2 className="text-sm font-semibold text-slate-100">
          {isRetry ? `修改并重试任务：${mode.task.title}` : "新建任务"}
        </h2>

        <div className="mt-4 space-y-3">
          {!isRetry && (
            <div>
              <label htmlFor="task-title" className="block text-xs text-slate-300">
                任务标题
              </label>
              <input
                id="task-title"
                type="text"
                required
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="例如：实现登录表单校验"
                className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-slate-100 focus:border-sky-500 focus:outline-none"
              />
            </div>
          )}

          <div>
            <label htmlFor="task-prompt" className="block text-xs text-slate-300">
              任务提示词（支持多行）
            </label>
            <textarea
              id="task-prompt"
              rows={5}
              required
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              placeholder="描述具体需求与边界约束..."
              className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-slate-100 focus:border-sky-500 focus:outline-none"
            />
          </div>

          <div>
            <label htmlFor="task-verify" className="block text-xs text-slate-300">
              验收命令（可选，主进程退出 0 后自动执行）
            </label>
            <input
              id="task-verify"
              type="text"
              value={verifyCmd}
              onChange={(e) => setVerifyCmd(e.target.value)}
              placeholder="例如：pnpm test 或 pytest -q"
              className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-xs text-slate-100 focus:border-sky-500 focus:outline-none"
            />
          </div>

          {!isRetry && existingTasks.length > 0 && (
            <div>
              <span className="block text-xs text-slate-300">前置依赖任务（可选）</span>
              <div className="mt-1.5 max-h-28 space-y-1 overflow-y-auto rounded-lg border border-slate-800 bg-slate-950 p-2">
                {existingTasks.map((item) => (
                  <label
                    key={item.task_id}
                    className="flex cursor-pointer items-center gap-2 text-xs text-slate-300"
                  >
                    <input
                      type="checkbox"
                      checked={dependsOn.includes(item.task_id)}
                      onChange={() => toggleDep(item.task_id)}
                      className="accent-sky-500"
                    />
                    <span className="truncate">{item.title}</span>
                    <span className="ml-auto text-[10px] text-slate-500">{item.status}</span>
                  </label>
                ))}
              </div>
            </div>
          )}
        </div>

        <div className="mt-5 flex justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg border border-slate-700 bg-slate-800 px-3.5 py-1.5 text-xs text-slate-200 hover:bg-slate-700"
          >
            取消
          </button>
          <button
            type="submit"
            disabled={!canSubmit}
            className="rounded-lg bg-sky-600 px-4 py-1.5 text-xs font-semibold text-white hover:bg-sky-500 disabled:opacity-50"
          >
            {isRetry ? "确认重排" : "加入看板"}
          </button>
        </div>
      </form>
    </div>
  );
}
