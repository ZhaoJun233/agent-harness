import type { BootPhase } from "../hooks/useHarnessState";

interface StartupGuardProps {
  readonly phase: Exclude<BootPhase, "ready">;
  readonly attempt: number;
  readonly message: string;
  readonly onRetry: () => void;
}

export function StartupGuard({ phase, attempt, message, onRetry }: StartupGuardProps) {
  const isConflict = phase === "port_conflict";

  return (
    <div className="flex h-full w-full items-center justify-center bg-slate-950 p-6 text-slate-100">
      <div className="w-full max-w-lg rounded-2xl border border-slate-800 bg-slate-900/90 p-7 shadow-2xl">
        <div className="mb-4 flex items-center gap-3">
          <div
            className={`h-3 w-3 rounded-full ${
              isConflict ? "bg-rose-500" : "animate-pulse bg-sky-400"
            }`}
          />
          <span className="text-xs font-semibold tracking-wider text-slate-400 uppercase">
            Agent Harness Workbench
          </span>
        </div>

        <h1 className="text-xl font-semibold text-slate-50">
          {isConflict ? "本地端口 18420 发生占用冲突" : "正在唤醒本地多 Agent 引擎"}
        </h1>
        <p className="mt-2 text-sm leading-relaxed text-slate-300">{message}</p>

        {isConflict ? (
          <div className="mt-4 rounded-xl border border-rose-500/30 bg-rose-950/30 p-4 text-xs leading-relaxed text-rose-200">
            <p className="font-medium text-rose-100">排障指引：</p>
            <ul className="mt-1.5 list-disc space-y-1 pl-4">
              <li>
                检测到 <code className="rounded bg-slate-900 px-1 py-0.5">127.0.0.1:18420</code>{" "}
                未返回 <code className="rounded bg-slate-900 px-1 py-0.5">agent-harness</code>{" "}
                身份指纹。
              </li>
              <li>
                可在终端执行{" "}
                <code className="rounded bg-slate-900 px-1 py-0.5">
                  netstat -ano | findstr 18420
                </code>{" "}
                定位并结束占用进程。
              </li>
              <li>释放端口后点击下方「重新检测」恢复连接。</li>
            </ul>
          </div>
        ) : (
          <p className="mt-4 text-xs text-slate-400">
            正在轮询 <code className="text-slate-300">http://127.0.0.1:18420/api/health</code>
            （第 {attempt + 1} 次探测）
          </p>
        )}

        <div className="mt-6 flex items-center justify-end gap-3">
          <button
            type="button"
            onClick={onRetry}
            className="rounded-lg bg-sky-600 px-4 py-2 text-sm font-medium text-white transition hover:bg-sky-500"
          >
            重新检测
          </button>
        </div>
      </div>
    </div>
  );
}
