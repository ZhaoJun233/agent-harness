import type { BootPhase } from "../hooks/useHarnessState";

interface StartupGuardProps {
  readonly phase: Exclude<BootPhase, "ready">;
  readonly attempt: number;
  readonly message: string;
  readonly apiBaseUrl: string;
  readonly onRetry: () => void;
  readonly onExit?: () => void;
}

function parseTargetEndpoint(apiBaseUrl: string): {
  readonly hostPort: string;
  readonly port: string;
  readonly healthUrl: string;
} {
  const clean = apiBaseUrl.replace(/\/+$/, "");
  try {
    const url = new URL(clean);
    const port = url.port || (url.protocol === "https:" ? "443" : "80");
    return { hostPort: url.host, port, healthUrl: `${clean}/api/health` };
  } catch {
    return { hostPort: clean, port: "18420", healthUrl: `${clean}/api/health` };
  }
}

export function StartupGuard({
  phase,
  attempt,
  message,
  apiBaseUrl,
  onRetry,
  onExit,
}: StartupGuardProps) {
  const isConflict = phase === "port_conflict";
  const isSidecarFailed = phase === "sidecar_failed";
  const isSidecarError = phase === "sidecar_error";
  const isError = isConflict || isSidecarFailed || isSidecarError;
  const endpoint = parseTargetEndpoint(apiBaseUrl);

  return (
    <div className="flex h-full w-full items-center justify-center bg-slate-950 p-6 text-slate-100">
      <div className="w-full max-w-lg rounded-2xl border border-slate-800 bg-slate-900/90 p-7 shadow-2xl">
        <div className="mb-4 flex items-center gap-3">
          <div
            className={`h-3 w-3 rounded-full ${
              isError ? "bg-rose-500" : "animate-pulse bg-sky-400"
            }`}
          />
          <span className="text-xs font-semibold tracking-wider text-slate-400 uppercase">
            Agent Harness Workbench
          </span>
        </div>

        <h1 className="text-xl font-semibold text-slate-50">
          {isConflict
            ? `本地端口 ${endpoint.port} 发生占用冲突`
            : isSidecarFailed
              ? "内置后端引擎未能启动"
              : isSidecarError
                ? "本地后端通道异常（运行状态未知）"
                : "正在唤醒本地多 Agent 引擎"}
        </h1>
        <p className="mt-2 text-sm leading-relaxed text-slate-300">{message}</p>

        {isError ? (
          <div className="mt-4 rounded-xl border border-rose-500/30 bg-rose-950/30 p-4 text-xs leading-relaxed text-rose-200">
            <p className="font-medium text-rose-100">排障指引：</p>
            <ul className="mt-1.5 list-disc space-y-1 pl-4">
              <li>
                {isSidecarFailed ? (
                  "请检查是否已开启另一个 Agent Harness 窗口，或确认内置后端未被安全软件拦截。"
                ) : (
                  <>
                    检测到{" "}
                    <code className="rounded bg-slate-900 px-1 py-0.5">{endpoint.hostPort}</code>{" "}
                    未返回 <code className="rounded bg-slate-900 px-1 py-0.5">agent-harness</code>{" "}
                    身份指纹。
                  </>
                )}
              </li>
              <li>
                可在终端执行{" "}
                <code className="rounded bg-slate-900 px-1 py-0.5">
                  {`netstat -ano | findstr ${endpoint.port}`}
                </code>{" "}
                定位并结束占用进程。
              </li>
              <li>释放端口后点击下方「重新检测」恢复连接。</li>
            </ul>
          </div>
        ) : (
          <p className="mt-4 text-xs text-slate-400">
            正在轮询 <code className="text-slate-300">{endpoint.healthUrl}</code>
            （第 {attempt + 1} 次探测）
          </p>
        )}

        <div className="mt-6 flex items-center justify-end gap-3">
          {isError && onExit && (
            <button
              type="button"
              onClick={onExit}
              className="rounded-lg border border-slate-700 bg-slate-800 px-4 py-2 text-sm font-medium text-slate-200 transition hover:bg-slate-700"
            >
              退出应用
            </button>
          )}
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
