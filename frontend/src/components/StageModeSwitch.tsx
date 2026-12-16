import type { StageMode } from "../types/agentOs";

export interface StageModeSwitchProps {
  readonly mode?: StageMode;
  readonly onChange: (mode: StageMode) => void;
}

const ITEMS: ReadonlyArray<{
  readonly id: StageMode;
  readonly label: string;
  readonly hint: string;
}> = [
  { id: "chat", label: "对话", hint: "对话视图 (Alt+1)" },
  { id: "cli", label: "终端", hint: "终端视图 (Alt+2)" },
  { id: "split", label: "分屏", hint: "对话与终端分屏 (Alt+3)" },
];

export function StageModeSwitch({ mode, onChange }: StageModeSwitchProps) {
  return (
    <fieldset
      aria-label="主舞台视图模式"
      data-stage-mode-switch="true"
      className="m-0 inline-flex shrink-0 items-center gap-0.5 rounded-full border border-[var(--border-hairline)] bg-[var(--bg-canvas)]/80 p-0.5"
    >
      {ITEMS.map((item) => {
        const active = mode === item.id;
        return (
          <button
            key={item.id}
            type="button"
            title={item.hint}
            aria-pressed={active}
            data-stage-mode={item.id}
            onClick={() => onChange(item.id)}
            className={`ui-transition rounded-full px-2.5 py-0.5 text-2xs font-medium whitespace-nowrap ${
              active
                ? "bg-[var(--bg-elevated)] text-[var(--text-primary)] shadow-xs"
                : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            }`}
          >
            {item.label}
          </button>
        );
      })}
    </fieldset>
  );
}
