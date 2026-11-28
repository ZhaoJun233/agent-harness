import { resolveAgentDisplayName } from "../hooks/useAgentAliases";
import type { TerminalViewMode } from "../hooks/useLayoutPreferences";
import type { AgentSlotState } from "../types/protocol";
import { AGENT_STATUS_META } from "../types/statusMeta";
import { StatusDot } from "./StatusDot";

export interface SlotTabBarProps {
  readonly slots: readonly AgentSlotState[];
  readonly aliases: Readonly<Record<string, string>>;
  readonly focusedAgentId: string;
  readonly viewMode: TerminalViewMode;
  readonly isNarrow: boolean;
  readonly fontSize: number;
  readonly onSelectSlot: (agentId: string) => void;
  readonly onToggleViewMode: () => void;
  readonly onFontSizeDelta: (delta: -1 | 1) => void;
}

export function SlotTabBar(props: SlotTabBarProps) {
  const { slots, aliases, focusedAgentId, viewMode, isNarrow, fontSize } = props;
  const showTabs = isNarrow || viewMode === "tabs";

  return (
    <div className="flex items-center justify-between gap-2 border-b border-[var(--border-hairline)] bg-[var(--bg-chrome)] px-2.5 py-1">
      <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
        {slots.map((slot) => {
          const active = focusedAgentId === slot.agent_id;
          const meta = AGENT_STATUS_META[slot.status];
          const displayName = resolveAgentDisplayName(slot.agent_id, aliases);
          return (
            <button
              key={slot.agent_id}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => props.onSelectSlot(slot.agent_id)}
              className={`flex shrink-0 items-center gap-1.5 rounded-md border px-2 py-0.5 text-2xs transition ${
                active
                  ? "border-[var(--state-running)] bg-[var(--bg-elevated)] font-medium text-[var(--text-primary)]"
                  : "border-transparent text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)]"
              }`}
            >
              <StatusDot tone={meta.tone} pulse={meta.pulse} sizeClass="h-1.5 w-1.5" />
              <span className="max-w-28 truncate">{displayName}</span>
              <span className="font-mono text-3xs text-[var(--text-muted)]">{slot.preset_id}</span>
            </button>
          );
        })}
      </div>

      <div className="flex shrink-0 items-center gap-1">
        <button
          type="button"
          title="缩小终端字号"
          disabled={fontSize <= 11}
          onClick={() => props.onFontSizeDelta(-1)}
          className="rounded border border-[var(--border-hairline)] px-1.5 py-0.5 font-mono text-3xs text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] disabled:opacity-40"
        >
          A-
        </button>
        <span className="font-mono text-3xs text-[var(--text-muted)] tabular-nums">{fontSize}</span>
        <button
          type="button"
          title="放大终端字号"
          disabled={fontSize >= 16}
          onClick={() => props.onFontSizeDelta(1)}
          className="rounded border border-[var(--border-hairline)] px-1.5 py-0.5 font-mono text-3xs text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] disabled:opacity-40"
        >
          A+
        </button>
        {!isNarrow && (
          <button
            type="button"
            onClick={props.onToggleViewMode}
            className="ml-1 rounded border border-[var(--border-subtle)] px-2 py-0.5 text-3xs text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
          >
            {showTabs ? "网格模式" : "标签模式"}
          </button>
        )}
      </div>
    </div>
  );
}
