import type { ITheme } from "@xterm/xterm";
import { useEffect, useState } from "react";
import { resolveAgentDisplayName } from "../hooks/useAgentAliases";
import type { LayoutPreferencesHandle } from "../hooks/useLayoutPreferences";
import { clampTerminalFontSize, isSlotVisibleInWorkspace } from "../hooks/useWorkbenchLayout";
import type { AgentSlotState } from "../types/protocol";
import { SlotTabBar } from "./SlotTabBar";
import { TerminalPane } from "./TerminalPane";

const NARROW_WIDTH_BREAKPOINT = 1120;

export interface TerminalWorkspaceProps {
  readonly currentRepo: string | null;
  readonly slots: readonly AgentSlotState[];
  readonly aliases: Readonly<Record<string, string>>;
  readonly layout: LayoutPreferencesHandle;
  readonly focusedAgentId: string;
  readonly expandedAgentId: string | null;
  readonly renamingAgentId: string | null;
  readonly busyKeys: ReadonlySet<string>;
  readonly canStartManual: boolean;
  readonly xtermTheme: ITheme;
  readonly onFocusAgent: (agentId: string) => void;
  readonly onToggleExpandPane: (agentId: string) => void;
  readonly onStartRename: (agentId: string) => void;
  readonly onCommitRename: (agentId: string, nextName: string) => void;
  readonly onCancelRename: () => void;
  readonly onRegisterWriter: (agentId: string, writer: ((text: string) => void) | null) => void;
  readonly onStartManual: (agentId: string) => void;
  readonly onKill: (agentId: string) => void;
  readonly onInspect: (slot: AgentSlotState) => void;
}

export function TerminalWorkspace(props: TerminalWorkspaceProps) {
  const { currentRepo, slots, aliases, layout, focusedAgentId, expandedAgentId } = props;
  const { prefs, patchPrefs } = layout;
  const [isNarrow, setIsNarrow] = useState(
    () => typeof window !== "undefined" && window.innerWidth < NARROW_WIDTH_BREAKPOINT,
  );

  useEffect(() => {
    const onResize = (): void => setIsNarrow(window.innerWidth < NARROW_WIDTH_BREAKPOINT);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  const isSingleVisible =
    isNarrow || prefs.viewMode === "tabs" || expandedAgentId !== null || slots.length <= 1;
  const gridClass = isSingleVisible ? "grid-cols-1 grid-rows-1" : "grid-cols-2 auto-rows-fr";

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-[var(--bg-canvas)]">
      <SlotTabBar
        slots={slots}
        aliases={aliases}
        focusedAgentId={focusedAgentId}
        viewMode={prefs.viewMode}
        isNarrow={isNarrow}
        fontSize={prefs.terminalFontSize}
        onSelectSlot={props.onFocusAgent}
        onToggleViewMode={() =>
          patchPrefs((prev) => ({
            ...prev,
            viewMode: prev.viewMode === "tabs" ? "grid" : "tabs",
          }))
        }
        onFontSizeDelta={(delta) =>
          patchPrefs((prev) => ({
            ...prev,
            terminalFontSize: clampTerminalFontSize(prev.terminalFontSize + delta),
          }))
        }
      />

      <div className={`grid min-h-0 flex-1 gap-2 p-2 ${gridClass}`}>
        {slots.map((slot) => {
          const isVisible = isSlotVisibleInWorkspace(slot.agent_id, {
            viewMode: prefs.viewMode,
            expandedAgentId,
            focusedAgentId,
            forceTabs: isNarrow,
          });
          const hasAlias = Boolean(aliases[slot.agent_id]);
          const displayName = resolveAgentDisplayName(slot.agent_id, aliases);
          return (
            <div
              key={`${currentRepo ?? "none"}:${slot.agent_id}`}
              data-slot-id={slot.agent_id}
              ref={(el) => {
                if (el) el.inert = !isVisible;
              }}
              className={isVisible ? "flex h-full min-h-0 w-full flex-col" : "hidden"}
            >
              <TerminalPane
                slot={slot}
                displayName={displayName}
                isAlias={hasAlias}
                isFocused={focusedAgentId === slot.agent_id}
                isExpanded={expandedAgentId === slot.agent_id}
                editing={props.renamingAgentId === slot.agent_id}
                busy={
                  props.busyKeys.has(`start-${slot.agent_id}`) ||
                  props.busyKeys.has(`kill-${slot.agent_id}`)
                }
                canStart={props.canStartManual}
                xtermTheme={props.xtermTheme}
                fontSize={prefs.terminalFontSize}
                onFocus={props.onFocusAgent}
                onToggleExpand={props.onToggleExpandPane}
                onStartRename={props.onStartRename}
                onCommitRename={props.onCommitRename}
                onCancelRename={props.onCancelRename}
                onRegisterWriter={props.onRegisterWriter}
                onStartManual={props.onStartManual}
                onKill={props.onKill}
                onInspect={props.onInspect}
              />
            </div>
          );
        })}
      </div>
    </div>
  );
}
