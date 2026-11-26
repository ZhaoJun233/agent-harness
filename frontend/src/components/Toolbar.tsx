import type {
  CliPresetId,
  CliPresetStatus,
  WorkspaceInfo,
  WsConnectionState,
} from "../types/protocol";

interface ToolbarProps {
  readonly workspace: WorkspaceInfo | null;
  readonly presets: readonly CliPresetStatus[];
  readonly selectedPreset: CliPresetId;
  readonly selectedPresetAvailable: boolean;
  readonly customCmd: string;
  readonly paneCount: number;
  readonly minPaneCount: number;
  readonly autoFix: boolean;
  readonly orchestratorRunning: boolean;
  readonly hasActiveWork: boolean;
  readonly wsStatus: WsConnectionState;
  readonly hasAnyBusy: boolean;
  readonly stoppingOrchestrator: boolean;
  readonly onSelectPreset: (id: CliPresetId) => void;
  readonly onCustomCmdChange: (cmd: string) => void;
  readonly onPaneCountChange: (count: number) => void;
  readonly onAutoFixChange: (enabled: boolean) => void;
  readonly onSwitchWorkspace: (repoRoot: string) => void;
  readonly onOpenPicker: () => void;
  readonly onOpenNewTask: () => void;
  readonly onStartAll: () => void;
  readonly onStopAll: () => void;
}

const WS_BADGE_MAP: Record<WsConnectionState, { readonly dot: string; readonly label: string }> = {
  open: { dot: "bg-emerald-400", label: "实时已连" },
  connecting: { dot: "bg-sky-400 animate-pulse", label: "连接中" },
  reconnecting: { dot: "bg-amber-400 animate-pulse", label: "重连中" },
  closed: { dot: "bg-rose-500", label: "已断开" },
};

function repoDisplayName(repoRoot: string): string {
  const parts = repoRoot.replace(/[\\/]+$/, "").split(/[\\/]/);
  return parts[parts.length - 1] || repoRoot;
}

function buildRecentOptions(workspace: WorkspaceInfo | null): readonly string[] {
  if (!workspace) return [];
  const items = [...workspace.recent_workspaces];
  if (!items.includes(workspace.repo_root)) {
    items.unshift(workspace.repo_root);
  }
  return items;
}

function canStartOrchestrator(props: ToolbarProps): boolean {
  if (props.hasActiveWork || props.hasAnyBusy || !props.workspace?.is_git_repo) return false;
  if (props.selectedPreset === "shell" || !props.selectedPresetAvailable) return false;
  return props.selectedPreset !== "custom" || props.customCmd.trim().length > 0;
}

export function Toolbar(props: ToolbarProps) {
  const { workspace, presets, selectedPreset, customCmd, paneCount, autoFix } = props;
  const wsBadge = WS_BADGE_MAP[props.wsStatus];
  const recentOptions = buildRecentOptions(workspace);
  const workspaceSwitchDisabled = props.hasActiveWork || props.hasAnyBusy;
  const startDisabled = !canStartOrchestrator(props);

  return (
    <header className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 bg-slate-900/80 px-4 py-2.5">
      <div className="flex flex-wrap items-center gap-2.5">
        <div
          title={workspace?.repo_root}
          className="flex items-center gap-2 rounded-lg border border-slate-700/80 bg-slate-950 px-2.5 py-1.5"
        >
          <span className="text-xs font-semibold text-sky-400">
            {workspace ? repoDisplayName(workspace.repo_root) : "未选择"}
          </span>
          {workspace?.is_git_repo ? (
            <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 text-[11px] font-medium text-emerald-300">
              {workspace.branch ?? "HEAD"} · {workspace.head_commit?.slice(0, 7) ?? "init"}
            </span>
          ) : (
            <span className="rounded bg-amber-500/20 px-1.5 py-0.5 text-[11px] text-amber-300">
              非 Git 仓库
            </span>
          )}
        </div>

        {recentOptions.length > 0 && (
          <select
            aria-label="最近项目"
            disabled={workspaceSwitchDisabled}
            value={workspace?.repo_root ?? ""}
            onChange={(e) => {
              if (e.target.value && e.target.value !== workspace?.repo_root) {
                props.onSwitchWorkspace(e.target.value);
              }
            }}
            className="max-w-44 rounded-lg border border-slate-700 bg-slate-950 px-2 py-1.5 text-xs text-slate-200 disabled:opacity-50"
          >
            {recentOptions.map((item) => (
              <option key={item} value={item} title={item}>
                {repoDisplayName(item)}
              </option>
            ))}
          </select>
        )}

        <button
          type="button"
          disabled={workspaceSwitchDisabled}
          onClick={props.onOpenPicker}
          className="rounded-lg border border-slate-700 bg-slate-800 px-2.5 py-1.5 text-xs font-medium text-slate-200 transition hover:bg-slate-700 disabled:cursor-not-allowed disabled:opacity-50"
        >
          浏览目录
        </button>

        <div className="flex items-center gap-1.5 rounded-lg border border-slate-800 bg-slate-950/70 px-2 py-1">
          {presets.map((preset) => {
            const active = selectedPreset === preset.preset_id;
            return (
              <button
                key={preset.preset_id}
                type="button"
                disabled={!preset.available || props.orchestratorRunning}
                title={preset.resolved_path ?? (preset.available ? preset.label : "未安装")}
                onClick={() => props.onSelectPreset(preset.preset_id)}
                className={`flex items-center gap-1.5 rounded-md px-2 py-1 text-xs transition ${
                  active
                    ? "bg-sky-600/25 text-sky-200 ring-1 ring-sky-500/50"
                    : "text-slate-300 hover:bg-slate-800"
                } disabled:cursor-not-allowed disabled:opacity-40`}
              >
                <span
                  className={`h-1.5 w-1.5 rounded-full ${
                    preset.available ? "bg-emerald-400" : "bg-slate-600"
                  }`}
                />
                {preset.executable}
              </button>
            );
          })}
        </div>

        {selectedPreset === "custom" && (
          <input
            type="text"
            aria-label="自定义 CLI 命令"
            placeholder="输入自定义命令..."
            value={customCmd}
            disabled={props.orchestratorRunning}
            onChange={(e) => props.onCustomCmdChange(e.target.value)}
            className="w-44 rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-slate-100 placeholder:text-slate-500 focus:border-sky-500 focus:outline-none"
          />
        )}
      </div>

      <div className="flex flex-wrap items-center gap-2.5">
        <div className="flex items-center gap-1 rounded-lg border border-slate-800 bg-slate-950 p-0.5 text-xs">
          {[1, 2, 3, 4].map((num) => (
            <button
              key={num}
              type="button"
              disabled={num < props.minPaneCount || props.orchestratorRunning}
              onClick={() => props.onPaneCountChange(num)}
              className={`rounded-md px-2 py-1 transition ${
                paneCount === num
                  ? "bg-slate-700 font-medium text-white"
                  : "text-slate-400 hover:text-slate-200"
              } disabled:cursor-not-allowed disabled:opacity-40`}
            >
              {num}分屏
            </button>
          ))}
        </div>

        <label className="flex cursor-pointer items-center gap-1.5 rounded-lg border border-slate-800 bg-slate-950 px-2.5 py-1.5 text-xs text-slate-300">
          <input
            type="checkbox"
            checked={autoFix}
            disabled={props.orchestratorRunning}
            onChange={(e) => props.onAutoFixChange(e.target.checked)}
            className="accent-sky-500"
          />
          自动回炉
        </label>

        <button
          type="button"
          onClick={props.onOpenNewTask}
          className="rounded-lg border border-sky-500/40 bg-sky-500/15 px-3 py-1.5 text-xs font-medium text-sky-200 transition hover:bg-sky-500/25"
        >
          + 新建任务
        </button>

        {props.orchestratorRunning ? (
          <button
            type="button"
            disabled={props.stoppingOrchestrator}
            onClick={props.onStopAll}
            className="rounded-lg bg-rose-600 px-3.5 py-1.5 text-xs font-semibold text-white transition hover:bg-rose-500 disabled:opacity-50"
          >
            全部停止
          </button>
        ) : (
          <button
            type="button"
            disabled={startDisabled}
            title={
              selectedPreset === "shell"
                ? "Shell 预设仅用于单工位手动终端；自动排单请选择 Claude / Codex / Gemini 或自定义命令"
                : undefined
            }
            onClick={props.onStartAll}
            className="rounded-lg bg-emerald-600 px-3.5 py-1.5 text-xs font-semibold text-white transition hover:bg-emerald-500 disabled:cursor-not-allowed disabled:opacity-50"
          >
            全部启动
          </button>
        )}

        <div className="flex items-center gap-1.5 pl-1 text-[11px] text-slate-400">
          <span className={`h-2 w-2 rounded-full ${wsBadge.dot}`} />
          <span>{wsBadge.label}</span>
        </div>
      </div>
    </header>
  );
}
