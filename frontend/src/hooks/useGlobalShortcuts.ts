import type { StageMode } from "../types/agentOs";
import { useKeymap } from "./useKeymap";

export interface UseGlobalShortcutsOptions {
  readonly disabled?: boolean;
  readonly onCommandPalette?: () => void;
  readonly onToggleSettings?: () => void;
  readonly onToggleSidebar?: () => void;
  readonly onToggleInspector?: () => void;
  readonly onSelectStageMode?: (mode: StageMode) => void;
  readonly onFocusApproval?: () => void;
  readonly onCycleTheme?: () => void;
}

const STAGE_KEY_MAP: Readonly<Record<string, StageMode>> = {
  "1": "chat",
  "2": "cli",
  "3": "split",
};

function chord(event: KeyboardEvent) {
  const mod = event.ctrlKey || event.metaKey;
  const key = event.key.toLowerCase();
  if (mod && !event.altKey) return modifiedChord(event, key);
  if (mod || !event.altKey || event.shiftKey) return null;
  if (key === "a") return "onFocusApproval";
  if (STAGE_KEY_MAP[key]) return "onSelectStageMode";
  return null;
}

function modifiedChord(event: KeyboardEvent, key: string) {
  if (event.shiftKey) return key === "l" ? "onCycleTheme" : null;
  if (key === "," || event.code === "Comma") return "onToggleSettings";
  if (key === "k") return "onCommandPalette";
  if (key === "]" || event.code === "BracketRight") return "onToggleInspector";
  if (key === "b") return "onToggleSidebar";
  return null;
}

function editable(target: EventTarget | null) {
  return (
    target instanceof HTMLElement &&
    (target.matches("input, textarea, select") || target.isContentEditable)
  );
}

export function isGlobalAgentOsChord(event: KeyboardEvent): boolean {
  return chord(event) !== null;
}

export function useGlobalShortcuts(options: UseGlobalShortcutsOptions): void {
  useKeymap(0, (event) => {
    if (options.disabled) return false;
    const action = chord(event);
    if (!action || !options[action]) return false;
    if (action === "onToggleSidebar" && editable(event.target)) return false;
    event.preventDefault();
    if (action === "onSelectStageMode") {
      options.onSelectStageMode?.(STAGE_KEY_MAP[event.key] as StageMode);
    } else options[action]?.();
    return true;
  });
}
