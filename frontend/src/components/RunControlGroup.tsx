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
    <div className="flex min-w-0 flex-1 items-center justify-center gap-2">
      <div className="flex min-w-0 items-center gap-0.5 overflow-x-auto rounded-md bg-[var(--bg-canvas)]/75 p-0.5">
        {presets.map((preset) => {
          const active = selectedPreset === preset.preset_id;
          return (
            <button
              key={preset.preset_id}
              type="button"
              disabled={!preset.available || props.orchestratorRunning}
              title={preset.resolved_path ?? (preset.available ? preset.label : "未安装")}
              onClick={() => props.onSelectPreset(preset.preset_id)}
              className={`ui-transition flex shrink-0 items-center gap-1.5 rounded px-2 py-1 text-2xs ${
                active
                  ? "bg-[var(--bg-elevated)] font-medium text-[var(--text-primary)]"
                  : "text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)]/60 hover:text-[var(--text-primary)]"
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
          className="w-28 shrink-0 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 py-1 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] xl:w-36"
        />
      )}

      <span aria-hidden="true" className="h-4 w-px shrink-0 bg-[var(--border-hairline)]" />

      <div className="flex shrink-0 items-center gap-2">
        <select
          aria-label="并发槽位数"
          data-testid="pane-count-select"
          title="同步分屏数与自动编排并发槽位"
          value={paneCount}
          disabled={props.orchestratorRunning}
          onChange={(e) => props.onPaneCountChange(Number(e.target.value))}
          className="ui-transition rounded-md bg-[var(--bg-canvas)]/75 px-2 py-1 text-2xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-elevated)] disabled:cursor-not-allowed disabled:opacity-45"
        >
          {[1, 2, 3, 4].map((num) => (
            <option key={num} value={num} disabled={num < props.minPaneCount}>
              {`${num} 槽`}
            </option>
          ))}
        </select>

        <label
          title="当验收命令失败时自动重新分配空闲工位重试一次"
          className="ui-transition flex shrink-0 cursor-pointer items-center gap-1.5 rounded-md bg-[var(--bg-canvas)]/75 px-2 py-1 text-2xs text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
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
      </div>

      <span aria-hidden="true" className="h-4 w-px shrink-0 bg-[var(--border-hairline)]" />

      {props.orchestratorRunning ? (
        <button
          type="button"
          disabled={props.stoppingOrchestrator}
          onClick={props.onStopAll}
          className="ui-transition shrink-0 rounded-md bg-rose-600 px-3 py-1 text-xs font-semibold text-white tabular-nums hover:bg-rose-500 disabled:opacity-50"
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
          className="ui-transition shrink-0 rounded-md bg-[var(--cta-primary-bg)] px-3 py-1 text-xs font-semibold text-[var(--cta-primary-fg)] hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
        >
          全部启动
        </button>
      )}
    </div>
  );
}
