import type { TerminalSplitDirection, ThreePaneLayout } from "../hooks/layoutPrefsSchema";
import { resolveAgentDisplayName } from "../hooks/useAgentAliases";
import { isImeComposingKeyEvent } from "../hooks/useKeymap";
import type { TerminalViewMode } from "../hooks/useLayoutPreferences";
import type { AgentSlotState } from "../types/protocol";
import { AGENT_STATUS_META } from "../types/statusMeta";
import { CloseIcon, PlusIcon, SplitHorizontalIcon, SplitVerticalIcon } from "./Icons";
import { StatusDot } from "./StatusDot";

export interface SlotTabBarProps {
  readonly slots: readonly AgentSlotState[];
  readonly aliases: Readonly<Record<string, string>>;
  readonly focusedAgentId: string;
  readonly viewMode: TerminalViewMode;
  readonly isNarrow: boolean;
  readonly fontSize: number;
  readonly closedSlotIds?: readonly string[];
  readonly splitDirection?: TerminalSplitDirection;
  readonly threePaneLayout?: ThreePaneLayout;
  readonly visiblePaneCount?: number;
  readonly onSelectSlot: (agentId: string) => void;
  readonly onAddSlot?: (agentId?: string) => void;
  readonly onCloseSlot?: (agentId: string) => void;
  readonly onToggleSplitDirection?: () => void;
  readonly onToggleThreePaneLayout?: () => void;
  readonly onToggleViewMode: () => void;
  readonly onFontSizeDelta: (delta: -1 | 1) => void;
}

function SlotTabItem(opts: {
  readonly slot: AgentSlotState;
  readonly displayName: string;
  readonly active: boolean;
  readonly showClose: boolean;
  readonly onSelect: (agentId: string) => void;
  readonly onClose?: (agentId: string) => void;
}) {
  const { slot, displayName, active } = opts;
  const meta = AGENT_STATUS_META[slot.status];
  return (
    <div
      role="tab"
      tabIndex={active ? 0 : -1}
      aria-selected={active}
      onClick={() => opts.onSelect(slot.agent_id)}
      onKeyDown={(e) => {
        if (isImeComposingKeyEvent(e)) return;
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          opts.onSelect(slot.agent_id);
        }
      }}
      className={`ui-transition group/slot flex shrink-0 cursor-pointer items-center gap-1.5 rounded-md px-2 py-0.5 text-2xs ${
        active
          ? "bg-[var(--bg-elevated)] font-medium text-[var(--text-primary)]"
          : "text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)]/60 hover:text-[var(--text-primary)]"
      }`}
    >
      <StatusDot tone={meta.tone} pulse={meta.pulse} sizeClass="h-1.5 w-1.5" />
      <span className="max-w-28 truncate">{displayName}</span>
      <span className="font-mono text-2xs text-[var(--text-muted)]">{slot.preset_id}</span>
      {opts.showClose && (
        <button
          type="button"
          aria-label={`关闭 ${displayName}`}
          title={`关闭 ${displayName}`}
          onClick={(e) => {
            e.stopPropagation();
            opts.onClose?.(slot.agent_id);
          }}
          className="ui-transition rounded p-0.5 text-[var(--text-muted)] opacity-75 hover:bg-[var(--bg-canvas)] hover:text-[var(--text-primary)] hover:opacity-100"
        >
          <CloseIcon className="h-2.5 w-2.5" />
        </button>
      )}
    </div>
  );
}

function TwoPaneDirectionButton(props: SlotTabBarProps) {
  const isVert = props.splitDirection === "vertical";
  return (
    <button
      type="button"
      data-split-direction={props.splitDirection ?? "horizontal"}
      aria-label="切换分屏方向"
      title={isVert ? "当前：上下分屏，点击切换为左右分屏" : "当前：左右分屏，点击切换为上下分屏"}
      onClick={props.onToggleSplitDirection}
      className="ui-transition flex items-center gap-1 rounded px-1.5 py-0.5 text-2xs text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
    >
      {isVert ? (
        <SplitVerticalIcon className="h-3 w-3" />
      ) : (
        <SplitHorizontalIcon className="h-3 w-3" />
      )}
      <span>{isVert ? "上下分屏" : "左右分屏"}</span>
    </button>
  );
}

function SlotSplitControl(props: SlotTabBarProps) {
  if (props.isNarrow || props.viewMode === "tabs") return null;
  const paneCount = props.visiblePaneCount ?? props.slots.length;
  if (paneCount === 2 && props.onToggleSplitDirection) {
    return <TwoPaneDirectionButton {...props} />;
  }
  if (paneCount === 3 && props.onToggleThreePaneLayout) {
    return (
      <button
        type="button"
        data-three-pane-layout={props.threePaneLayout ?? "left-main"}
        aria-label="切换三屏布局"
        title="切换三屏主次分栏（左1右2 / 上2下1）"
        onClick={props.onToggleThreePaneLayout}
        className="ui-transition flex items-center gap-1 rounded px-1.5 py-0.5 text-2xs text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
      >
        <SplitHorizontalIcon className="h-3 w-3" />
        <span>{props.threePaneLayout === "top-main" ? "上2下1" : "左1右2"}</span>
      </button>
    );
  }
  return null;
}

export function SlotTabBar(props: SlotTabBarProps) {
  const { slots, aliases, focusedAgentId, viewMode, isNarrow, fontSize } = props;
  const showTabs = isNarrow || viewMode === "tabs";
  const canAdd = (props.closedSlotIds?.length ?? 0) > 0;

  return (
    <div className="flex items-center justify-between gap-2 border-b border-[var(--border-hairline)] bg-[var(--bg-chrome)] px-2.5 py-1">
      <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
        <div role="tablist" aria-label="终端槽位" className="flex items-center gap-0.5">
          {slots.map((slot) => (
            <SlotTabItem
              key={slot.agent_id}
              slot={slot}
              displayName={resolveAgentDisplayName(slot.agent_id, aliases)}
              active={focusedAgentId === slot.agent_id}
              showClose={Boolean(props.onCloseSlot)}
              onSelect={props.onSelectSlot}
              onClose={props.onCloseSlot}
            />
          ))}
        </div>

        {props.onAddSlot && (
          <button
            type="button"
            disabled={!canAdd}
            title={canAdd ? "打开新终端槽位" : "已打开全部 4 个槽位"}
            aria-label="新增终端槽位"
            onClick={() => props.onAddSlot?.()}
            className="ui-transition flex shrink-0 items-center justify-center rounded-md p-1 text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-40"
          >
            <PlusIcon className="h-3.5 w-3.5" />
          </button>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-1">
        <SlotSplitControl {...props} />
        <span aria-hidden="true" className="mx-0.5 h-3.5 w-px bg-[var(--border-hairline)]" />
        <button
          type="button"
          title="缩小终端字号"
          disabled={fontSize <= 11}
          onClick={() => props.onFontSizeDelta(-1)}
          className="ui-transition rounded px-1.5 py-0.5 font-mono text-2xs text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] disabled:opacity-40"
        >
          A-
        </button>
        <span className="font-mono text-2xs text-[var(--text-muted)] tabular-nums">{fontSize}</span>
        <button
          type="button"
          title="放大终端字号"
          disabled={fontSize >= 16}
          onClick={() => props.onFontSizeDelta(1)}
          className="ui-transition rounded px-1.5 py-0.5 font-mono text-2xs text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] disabled:opacity-40"
        >
          A+
        </button>
        {!isNarrow && (
          <>
            <span aria-hidden="true" className="mx-0.5 h-3.5 w-px bg-[var(--border-hairline)]" />
            <button
              type="button"
              onClick={props.onToggleViewMode}
              className="ui-transition rounded px-2 py-0.5 text-2xs text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
            >
              {showTabs ? "网格模式" : "标签模式"}
            </button>
          </>
        )}
      </div>
    </div>
  );
}
