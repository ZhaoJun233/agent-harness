import { useEffect, useRef, useState } from "react";
import type { TaskSpec } from "../types/protocol";
import type { TaskFormMode } from "../types/requests";

export type { TaskFormMode };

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
  const submitLockRef = useRef(false);

  useEffect(() => {
    if (!submitting) submitLockRef.current = false;
  }, [submitting]);

  useEffect(() => {
    if (!mode) return;
    if (mode.kind === "retry") {
      setTitle(mode.task.title);
      setPrompt(mode.task.prompt);
      setVerifyCmd(mode.task.verify_cmd ?? "");
      setDependsOn([...mode.task.depends_on]);
    } else {
      setTitle(mode.initialTitle ?? "");
      setPrompt(mode.initialPrompt ?? "");
      setVerifyCmd("");
      setDependsOn([]);
    }
  }, [mode]);

  useEffect(() => {
    if (!mode) return;
    submitLockRef.current = false;
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === "Escape" && !submitting && !e.isComposing && e.keyCode !== 229) onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [mode, onClose, submitting]);

  if (!mode) return null;

  const isRetry = mode.kind === "retry";
  const canSubmit = !submitting && prompt.trim().length > 0 && (isRetry || title.trim().length > 0);
  const inputCls =
    "mt-1 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-2 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)]";

  const toggleDep = (taskId: string): void => {
    setDependsOn((prev) =>
      prev.includes(taskId) ? prev.filter((id) => id !== taskId) : [...prev, taskId],
    );
  };

  const handleSubmit = (e: React.FormEvent): void => {
    e.preventDefault();
    if (!canSubmit || submitLockRef.current) return;
    submitLockRef.current = true;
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
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 backdrop-blur-xs"
      style={{ backgroundColor: "var(--overlay-scrim)" }}
    >
      <form
        onSubmit={handleSubmit}
        className="flex max-h-[85vh] w-full max-w-xl flex-col rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-5 shadow-2xl"
      >
        <h2 className="shrink-0 text-sm font-semibold text-[var(--text-primary)]">
          {isRetry ? `修改并重试任务：${mode.task.title}` : "新建任务"}
        </h2>

        <div className="mt-4 min-h-0 flex-1 space-y-3 overflow-y-auto pr-0.5">
          {!isRetry && (
            <div>
              <label htmlFor="task-title" className="block text-xs text-[var(--text-secondary)]">
                任务标题
              </label>
              <input
                id="task-title"
                type="text"
                required
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="例如：实现登录表单校验"
                className={inputCls}
              />
            </div>
          )}

          <div>
            <label htmlFor="task-prompt" className="block text-xs text-[var(--text-secondary)]">
              任务提示词（支持多行）
            </label>
            <textarea
              id="task-prompt"
              rows={5}
              required
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              placeholder="描述具体需求与边界约束..."
              className={inputCls}
            />
          </div>

          <div>
            <label htmlFor="task-verify" className="block text-xs text-[var(--text-secondary)]">
              验收命令（可选，主进程退出 0 后自动执行）
            </label>
            <input
              id="task-verify"
              type="text"
              value={verifyCmd}
              onChange={(e) => setVerifyCmd(e.target.value)}
              placeholder="例如：pnpm test 或 pytest -q"
              className={`${inputCls} font-mono`}
            />
          </div>

          {!isRetry && existingTasks.length > 0 && (
            <div>
              <span className="block text-xs text-[var(--text-secondary)]">
                前置依赖任务（可选）
              </span>
              <div className="mt-1.5 max-h-28 space-y-1 overflow-y-auto rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-canvas)] p-2">
                {existingTasks.map((item) => (
                  <label
                    key={item.task_id}
                    className="flex cursor-pointer items-center gap-2 text-xs text-[var(--text-secondary)]"
                  >
                    <input
                      type="checkbox"
                      checked={dependsOn.includes(item.task_id)}
                      onChange={() => toggleDep(item.task_id)}
                      className="accent-sky-500"
                    />
                    <span className="truncate text-[var(--text-primary)]">{item.title}</span>
                    <span className="ml-auto text-3xs text-[var(--text-muted)]">{item.status}</span>
                  </label>
                ))}
              </div>
            </div>
          )}
        </div>

        <div className="mt-5 flex shrink-0 justify-end gap-2">
          <button
            type="button"
            disabled={submitting}
            onClick={onClose}
            className="rounded-lg px-3.5 py-1.5 text-xs text-[var(--text-secondary)] transition hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] disabled:opacity-40"
          >
            取消
          </button>
          <button
            type="submit"
            disabled={!canSubmit}
            className="rounded-lg bg-[var(--cta-primary-bg)] px-4 py-1.5 text-xs font-semibold text-[var(--cta-primary-fg)] transition hover:opacity-90 disabled:opacity-40"
          >
            {isRetry ? "确认重排" : "加入队列"}
          </button>
        </div>
      </form>
    </div>
  );
}
