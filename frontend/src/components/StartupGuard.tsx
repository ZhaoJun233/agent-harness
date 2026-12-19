import { useState } from "react";
import type { BootPhase } from "../hooks/useLockbayState";
import { CopyIcon } from "./Icons";
import { StatusDot } from "./StatusDot";
import { WindowControls } from "./WindowControls";

interface StartupGuardProps {
  readonly phase: Exclude<BootPhase, "ready">;
  readonly attempt: number;
  readonly message: string;
  readonly apiBaseUrl: string;
  readonly onRetry: () => void;
  readonly onExit?: () => void;
}

const OFFLINE_ESCALATION_ATTEMPTS = 5;

function parseTargetEndpoint(apiBaseUrl: string) {
  const clean = apiBaseUrl.replace(/\/+$/, "");
  try {
    const url = new URL(clean);
    const port = url.port || (url.protocol === "https:" ? "443" : "80");
    return { hostPort: url.host, port, healthUrl: `${clean}/api/health` };
  } catch {
    return { hostPort: clean, port: "18420", healthUrl: `${clean}/api/health` };
  }
}

function TroubleGuide({
  phase,
  hostPort,
  port,
}: {
  readonly phase: StartupGuardProps["phase"];
  readonly hostPort: string;
  readonly port: string;
}) {
  if (phase === "port_conflict") {
    return (
      <>
        <li>
          检测到 <code className="rounded bg-[var(--bg-elevated)] px-1 py-0.5">{hostPort}</code>{" "}
          未返回 <code className="rounded bg-[var(--bg-elevated)] px-1 py-0.5">lockbay</code>{" "}
          身份指纹。
        </li>
        <li>
          可在终端执行{" "}
          <code className="rounded bg-[var(--bg-elevated)] px-1 py-0.5">
            {`netstat -ano | findstr ${port}`}
          </code>{" "}
          核对占用程序；请勿结束仍有任务运行的后端。
        </li>
        <li>释放端口后点击下方「重新检测」恢复连接。</li>
      </>
    );
  }
  if (phase === "daemon_error") {
    return <li>后端可能仍在运行。点击「重新检测」核对本窗口的后端状态。</li>;
  }
  return <li>请检查 lockbayd 日志，确认服务可访问后点击「重新检测」。</li>;
}

function resolveGuardTitle(phase: StartupGuardProps["phase"], port: string, isTimedOut: boolean) {
  if (phase === "port_conflict") return `本地端口 ${port} 发生占用冲突`;
  if (phase === "daemon_failed") return "内置后端引擎未能启动";
  if (phase === "daemon_error") return "本地后端通道异常（运行状态未知）";
  return isTimedOut ? "本地后端尚未响应（持续探测中）" : "正在启动 Lockbay";
}

function GuardTroublePanel(opts: {
  readonly phase: StartupGuardProps["phase"];
  readonly isTimedOut: boolean;
  readonly attempt: number;
  readonly endpoint: {
    readonly hostPort: string;
    readonly port: string;
    readonly healthUrl: string;
  };
}) {
  const { phase, isTimedOut, attempt, endpoint } = opts;
  return (
    <div className="mt-4 rounded-xl bg-[var(--cta-danger-bg)] p-4 text-xs leading-relaxed text-[var(--text-primary)]">
      <p className="font-semibold text-[var(--state-danger)]">排障指引：</p>
      <ul className="mt-1.5 list-disc space-y-1 pl-4 text-[var(--text-secondary)]">
        {isTimedOut ? (
          <li>
            已尝试 {attempt + 1} 次探测{" "}
            <code className="font-mono text-[var(--text-primary)]">{endpoint.healthUrl}</code>
            ，请确认本地 Lockbay 守护进程（lockbayd）已启动。
          </li>
        ) : (
          <TroubleGuide phase={phase} hostPort={endpoint.hostPort} port={endpoint.port} />
        )}
      </ul>
    </div>
  );
}

function MinimalStartupLoader({ message }: { readonly message: string }) {
  return (
    <div
      data-startup-loader="true"
      className="flex flex-col items-center justify-center gap-4 text-center"
    >
      <div
        role="progressbar"
        aria-label="正在启动 Lockbay"
        data-startup-spinner="true"
        className="relative flex h-12 w-12 items-center justify-center"
      >
        <svg viewBox="0 0 44 44" className="lockbay-spinner h-11 w-11" aria-hidden="true">
          <circle
            cx="22"
            cy="22"
            r="18"
            fill="none"
            stroke="var(--border-subtle)"
            strokeWidth="2.75"
          />
          <circle
            cx="22"
            cy="22"
            r="18"
            fill="none"
            stroke="var(--state-running)"
            strokeWidth="2.75"
            strokeLinecap="round"
            strokeDasharray="34 80"
          />
        </svg>
      </div>
      <div className="space-y-1">
        <p className="text-sm font-semibold tracking-wide text-[var(--text-primary)]">Lockbay</p>
        <p className="text-xs text-[var(--text-muted)]">{message || "正在连接本地引擎…"}</p>
      </div>
    </div>
  );
}

export function StartupGuard(props: StartupGuardProps) {
  const { phase, attempt, message, apiBaseUrl, onRetry, onExit } = props;
  const [copied, setCopied] = useState(false);
  const isError = phase !== "connecting";
  const isTimedOut = phase === "connecting" && attempt >= OFFLINE_ESCALATION_ATTEMPTS;
  const endpoint = parseTargetEndpoint(apiBaseUrl);
  const title = resolveGuardTitle(phase, endpoint.port, isTimedOut);
  const dotTone = isError ? "danger" : isTimedOut ? "warning" : "running";
  const showTroubleshoot = isError || isTimedOut;

  const handleCopyDiag = (): void => {
    const diag = `phase=${phase} attempt=${attempt + 1} url=${endpoint.healthUrl} msg=${message}`;
    void navigator.clipboard
      ?.writeText(diag)
      .then(() => {
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1800);
      })
      .catch(() => {});
  };

  return (
    <div className="flex h-full w-full flex-col bg-[var(--bg-canvas)] text-[var(--text-primary)]">
      <div
        data-tauri-drag-region=""
        className="flex h-9 shrink-0 items-center justify-end px-2.5 select-none"
      >
        <WindowControls onClose={onExit} />
      </div>

      <div className="flex flex-1 items-center justify-center p-6">
        {!showTroubleshoot ? (
          <MinimalStartupLoader message={message} />
        ) : (
          <div className="w-full max-w-lg rounded-2xl bg-[var(--bg-card)] p-7 [box-shadow:var(--shadow-modal)]">
            <div className="mb-4 flex items-center gap-2.5">
              <StatusDot tone={dotTone} pulse={!isError} sizeClass="h-2.5 w-2.5" />
              <span className="text-xs font-semibold tracking-wider text-[var(--text-secondary)] uppercase">
                Lockbay
              </span>
            </div>

            <h1 className="text-lg font-semibold text-[var(--text-primary)]">{title}</h1>
            <p className="mt-2 text-sm leading-relaxed text-[var(--text-secondary)]">{message}</p>

            <GuardTroublePanel
              phase={phase}
              isTimedOut={isTimedOut}
              attempt={attempt}
              endpoint={endpoint}
            />

            <div className="mt-3.5 flex items-center justify-between rounded-xl bg-[var(--bg-elevated)] px-3 py-2 text-xs">
              <span className="truncate font-mono text-[var(--text-primary)]">
                {endpoint.healthUrl} · 第 {attempt + 1} 次探测
              </span>
              <button
                type="button"
                onClick={handleCopyDiag}
                className="ui-transition ml-2 inline-flex shrink-0 items-center gap-1 rounded-lg px-2 py-0.5 text-2xs text-[var(--text-secondary)] hover:bg-[var(--bg-card)] hover:text-[var(--text-primary)]"
              >
                <CopyIcon className="h-3 w-3" />
                {copied ? "已复制" : "复制诊断"}
              </button>
            </div>

            <div className="mt-5 flex items-center justify-end gap-2.5">
              {onExit && (
                <button
                  type="button"
                  onClick={onExit}
                  className="ui-transition rounded-xl bg-[var(--bg-elevated)] px-4 py-1.5 text-xs font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                >
                  退出应用
                </button>
              )}
              <button
                type="button"
                onClick={onRetry}
                className="ui-transition rounded-xl bg-[var(--cta-primary-bg)] px-4 py-1.5 text-xs font-semibold text-[var(--cta-primary-fg)] hover:opacity-90"
              >
                重新检测
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
