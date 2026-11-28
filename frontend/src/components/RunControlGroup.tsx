import type { CliPresetId, CliPresetStatus } from "../types/protocol";
import { StatusDot } from "./StatusDot";

export interface RunControlGroupProps {
  readonly presets: readonly CliPresetStatus[];
  readonly selectedPreset: CliPresetId;
  readonly selectedPresetAvailable: boolean;
  readonly customCmd: string;
  readonly paneCount: number;
  readonly minPaneCount: number;
  readonly activeCount: number;
  readonly autoFix: boolean;
  readonly orchestratorRunning: boolean;
  readonly hasActiveWork: boolean;
  readonly hasAnyBusy: boolean;
  readonly isGitRepo: boolean;
  readonly stoppingOrchestrator: boolean;
  readonly onSelectPreset: (id: CliPresetId) => void;
  readonly onCustomCmdChange: (cmd: string) => void;
  readonly onPaneCountChange: (count: number) => void;
  readonly onAutoFixChange: (enabled: boolean) => void;
  readonly onStartAll: () => void;
  readonly onStopAll: () => void;
}

function canStartOrchestrator(props: RunControlGroupProps): boolean {
  if (props.hasActiveWork || props.hasAnyBusy || !props.isGitRepo) return false;
  if (props.selectedPreset === "shell" || !props.selectedPresetAvailable) return false;
  return props.selectedPreset !== "custom" || props.customCmd.trim().length > 0;
}

export function RunControlGroup(props: RunControlGroupProps) {
  const { presets, selectedPreset, customCmd, paneCount, autoFix, activeCount } = props;
  const startDisabled = !canStartOrchestrator(props);

  return (
    <div className="flex min-w-0 flex-1 items-center justify-center gap-1.5">
      <div className="flex min-w-0 items-center gap-1 overflow-x-auto rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-canvas)] p-0.5">
        {presets.map((preset) => {
          const active = selectedPreset === preset.preset_id;
          return (
            <button
              key={preset.preset_id}
              type="button"
              disabled={!preset.available || props.orchestratorRunning}
              title={preset.resolved_path ?? (preset.available ? preset.label : "未安装")}
              onClick={() => props.onSelectPreset(preset.preset_id)}
              className={`flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-2xs transition ${
                active
                  ? "bg-[var(--bg-elevated)] font-medium text-[var(--text-primary)] ring-1 ring-[var(--border-subtle)]"
                  : "text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
              } disabled:cursor-not-allowed disabled:opacity-45`}
            >
              <StatusDot tone={preset.available ? "completed" : "idle"} sizeClass="h-1.5 w-1.5" />
              {preset.executable}
            </button>
          );
        })}
      </div>

      {selectedPreset === "custom" && (
        <input
          type="text"
          aria-label="自定义 CLI 命令"
          placeholder="自定义命令..."
          value={customCmd}
          disabled={props.orchestratorRunning}
          onChange={(e) => props.onCustomCmdChange(e.target.value)}
          className="w-28 shrink-0 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 py-1 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] xl:w-36"
        />
      )}

      <div className="flex shrink-0 items-center gap-0.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-canvas)] p-0.5 text-2xs">
        {[1, 2, 3, 4].map((num) => (
          <button
            key={num}
            type="button"
            disabled={num < props.minPaneCount || props.orchestratorRunning}
            onClick={() => props.onPaneCountChange(num)}
            className={`rounded-md px-2 py-0.5 transition ${
              paneCount === num
                ? "bg-[var(--bg-elevated)] font-semibold text-[var(--text-primary)]"
                : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            } disabled:cursor-not-allowed disabled:opacity-40`}
          >
            {num}屏
          </button>
        ))}
      </div>

      <label
        title="当验收命令失败时自动重新分配空闲工位重试一次"
        className="flex shrink-0 cursor-pointer items-center gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-2 py-1 text-2xs text-[var(--text-secondary)]"
      >
        <input
          type="checkbox"
          checked={autoFix}
          disabled={props.orchestratorRunning}
          onChange={(e) => props.onAutoFixChange(e.target.checked)}
          className="accent-sky-500"
        />
        回炉
      </label>

      {props.orchestratorRunning ? (
        <button
          type="button"
          disabled={props.stoppingOrchestrator}
          onClick={props.onStopAll}
          className="shrink-0 rounded-lg bg-rose-600 px-3 py-1 text-xs font-semibold text-white tabular-nums transition hover:bg-rose-500 disabled:opacity-50"
        >
          {`全部停止 (${activeCount}/${paneCount})`}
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
          className="shrink-0 rounded-lg bg-[var(--cta-primary-bg)] px-3 py-1 text-xs font-semibold text-[var(--cta-primary-fg)] transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
        >
          全部启动
        </button>
      )}
    </div>
  );
}
