import { useEffect, useState } from "react";
import type { useDaemonDiagnostics } from "../hooks/useDaemonDiagnostics";
import { useSettingsDetails } from "../hooks/useSettingsDetails";
import type { Diagnostics, ProviderDiagnostic } from "../types/settingsDefaults";

const PROVIDER_LABELS: Readonly<Record<ProviderDiagnostic["provider"], string>> = {
  claude: "Claude Code",
  codex: "Codex CLI",
  gemini: "Gemini CLI",
};

const PROVIDER_ERROR_LABELS: Readonly<Record<NonNullable<ProviderDiagnostic["error"]>, string>> = {
  not_installed: "未安装",
  probe_failed: "探测失败",
  version_unverified: "版本未验证",
};

function ProviderDiagnosticRow({ item }: { readonly item: ProviderDiagnostic }) {
  const supported = item.capabilities.filter((c) => c.supported).length;
  const total = item.capabilities.length;
  const unsupported = item.capabilities.filter((c) => !c.supported).map((c) => c.scenario);
  const badge = item.available
    ? `可用 · ${item.version ?? "版本未知"}`
    : item.error
      ? PROVIDER_ERROR_LABELS[item.error]
      : "不可用";
  const modes = item.supported_modes.length > 0 ? item.supported_modes.join(" / ") : "无";

  return (
    <div className="setting-row" data-provider-diagnostic={item.provider}>
      <div>
        {PROVIDER_LABELS[item.provider]}
        <p>
          模式：{modes} · 能力矩阵：{supported}/{total} 支持
          {unsupported.length > 0 ? `（受限：${unsupported.join(", ")}）` : ""}
        </p>
      </div>
      <span className={item.available ? "badge ok" : "badge"}>{badge}</span>
    </div>
  );
}

function ProviderDiagnosticsBlock({ baseUrl }: { readonly baseUrl: string }) {
  const probe = useSettingsDetails(baseUrl, "providerDiagnostics");
  if (probe.error) {
    return (
      <div className="setting-row" data-provider-diagnostics="error">
        <span>Provider 能力矩阵探测失败，请稍后手动重试。</span>
        <span className="badge">失败</span>
      </div>
    );
  }
  if (!probe.data) {
    return (
      <div className="setting-row" data-provider-diagnostics="loading">
        <span>正在按需探测本地 CLI Provider 版本与能力矩阵…</span>
        <span className="badge">探测中</span>
      </div>
    );
  }
  return (
    <div data-provider-diagnostics="ready">
      {probe.data.providers.map((item) => (
        <ProviderDiagnosticRow key={item.provider} item={item} />
      ))}
    </div>
  );
}

function RuntimeInfo({ data }: { readonly data: Diagnostics }) {
  return (
    <>
      <div className="setting-row">
        实际回环监听地址<code>{data.listen_address}</code>
      </div>
      <div className="setting-row">
        跨工作区活跃任务
        <span className="badge info">
          {data.active_goals_count} 个 Goal · {data.active_processes_count} 个进程
        </span>
      </div>
      <h2>本地记忆和 Worktree 回收</h2>
      <div className="setting-row">
        本地记忆 · 字节上限
        <code>
          {data.memory_enabled ? "启用" : "停用"} ·{" "}
          {data.memory_enabled ? (data.memory_max_bytes ?? "未知") : "未知"}
        </code>
      </div>
      <div className="setting-row">
        <div>
          启动扫描 / 周期回收 TTL<p>仅非终态 Goal 的非活跃 Worker 按更新时间计算周期 TTL。</p>
        </div>
        <code>
          {data.startup_worktree_ttl_ms / 1000}s / {data.effective_worktree_ttl_ms}ms
        </code>
      </div>
      <h2>轮转日志与崩溃报告</h2>
      <div className="setting-row">
        <div>
          运行日志
          <p>
            {data.log_level} · {data.log_format} · 最多保留 {data.log_retention} 个文件
          </p>
        </div>
        <code>
          {data.logs_dir}/{data.log_filename_pattern}
        </code>
      </div>
      <div className="setting-row">
        崩溃报告与 CLI 日志
        <code>
          {data.crash_log}
          <br />
          {data.cli_crash_log}
        </code>
      </div>
    </>
  );
}

function HealthAndJobs({ baseUrl }: { readonly baseUrl: string }) {
  const health = useSettingsDetails(baseUrl, "health");
  const jobs = useSettingsDetails(baseUrl, "jobs");
  const info = health.data;
  return (
    <>
      <div className="setting-row">
        <div>
          守护进程健康状态 · 版本未提供
          <p>
            {info &&
              `${info.workspaces_count} 个工作区 · ${info.total_active_agents} 个活跃终端 · 父进程 ${info.parent_pid ?? "未知"}`}
          </p>
        </div>
        <span className={info ? "badge ok" : "badge"}>
          {info ? `${info.app} · ${info.status}` : (health.error ?? "正在检查…")}
        </span>
      </div>
      {info && (
        <div className="setting-row">
          当前工作区 ID<code>{info.active_workspace_id ?? "未打开"}</code>
        </div>
      )}
      <div className="setting-row">
        <div>
          计划任务预览<p>仅显示预排计划，不代表任务已执行。</p>
        </div>
        {jobs.data ? `PREVIEW · ${jobs.data.jobs.length} 项` : (jobs.error ?? "正在读取…")}
      </div>
      {jobs.data?.jobs.map((job) => (
        <div key={job.id} className="setting-row">
          {job.id} · {job.action}
          <code>{job.enabled ? (job.next_at ?? "未知") : "停用"}</code>
        </div>
      ))}
    </>
  );
}

export function SettingsDiagnostics({
  baseUrl,
  diagnostics,
}: {
  readonly baseUrl: string;
  readonly diagnostics: ReturnType<typeof useDaemonDiagnostics>;
}) {
  const { snapshot, refresh, failed } = diagnostics;
  const [revision, setRevision] = useState(0);
  const [providerRev, setProviderRev] = useState(0);
  useEffect(() => {
    void refresh();
  }, [refresh]);
  return (
    <>
      <h2>
        本机实例{" "}
        <button
          type="button"
          onClick={() => {
            void refresh();
            setRevision((v) => v + 1);
            setProviderRev((v) => v + 1);
          }}
        >
          刷新诊断
        </button>
      </h2>
      <HealthAndJobs key={`health-${revision}`} baseUrl={baseUrl} />
      {failed && <p role="alert">诊断读取失败，已有数据可能已过期。</p>}
      {snapshot && <RuntimeInfo data={snapshot} />}
      <h2>
        Provider 能力矩阵{" "}
        <button type="button" onClick={() => setProviderRev((v) => v + 1)}>
          重新探测 Provider
        </button>
      </h2>
      <ProviderDiagnosticsBlock key={`providers-${providerRev}`} baseUrl={baseUrl} />
      <h2>鉴权与配置边界</h2>
      <div className="setting-row">
        <div>
          单实例锁与凭据
          <p>
            daemon.lock 限制单实例。daemon.token 在启动时轮换并受访问控制保护。前端仅在内存中持有
            Bearer，WebSocket 使用 30 秒单次票据。
          </p>
        </div>
      </div>
      <div className="setting-row">
        <div>
          缓存策略<p>诊断、模拟及默认设置接口对成功和错误响应显式启用 no-store。</p>
        </div>
      </div>
      <div className="setting-row">
        只读配置 v1 / 新 Goal 默认值
        <code>
          ~/.lockbay/config.toml
          <br />
          ~/.lockbay/ui-defaults.toml
        </code>
      </div>
    </>
  );
}
