import { useEffect, useRef } from "react";
import type { StageMode } from "../types/agentOs";

export interface UseGlobalShortcutsOptions {
  readonly disabled?: boolean;
  readonly onCommandPalette?: () => void;
  readonly onToggleSidebar?: () => void;
  readonly onToggleInspector?: () => void;
  readonly onSelectStageMode?: (mode: StageMode) => void;
  readonly onFocusApproval?: () => void;
}

const STAGE_KEY_MAP: Readonly<Record<string, StageMode>> = {
  "1": "chat",
  "2": "cli",
  "3": "split",
};

function isEditableInput(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  const tag = target.tagName.toUpperCase();
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  return target instanceof HTMLElement && target.isContentEditable;
}

function handleModChord(e: KeyboardEvent, opts: UseGlobalShortcutsOptions, key: string): boolean {
  if (e.shiftKey || e.altKey) return false;
  if (key === "k" && opts.onCommandPalette) {
    e.preventDefault();
    opts.onCommandPalette();
    return true;
  }
  if ((key === "]" || e.code === "BracketRight") && opts.onToggleInspector) {
    e.preventDefault();
    opts.onToggleInspector();
    return true;
  }
  if (key === "b" && opts.onToggleSidebar && !isEditableInput(e.target)) {
    e.preventDefault();
    opts.onToggleSidebar();
    return true;
  }
  return false;
}

function handleAltChord(e: KeyboardEvent, opts: UseGlobalShortcutsOptions, key: string): boolean {
  if (e.ctrlKey || e.metaKey || e.shiftKey) return false;
  const stageMode = STAGE_KEY_MAP[key];
  if (stageMode && opts.onSelectStageMode) {
    e.preventDefault();
    opts.onSelectStageMode(stageMode);
    return true;
  }
  if (key === "a" && opts.onFocusApproval) {
    e.preventDefault();
    opts.onFocusApproval();
    return true;
  }
  return false;
}

export function isGlobalAgentOsChord(event: KeyboardEvent): boolean {
  const mod = event.ctrlKey || event.metaKey;
  const key = event.key.toLowerCase();
  if (mod && !event.altKey && !event.shiftKey) {
    return key === "k" || key === "b" || key === "]" || event.code === "BracketRight";
  }
  if (event.altKey && !mod && !event.shiftKey) {
    return key === "1" || key === "2" || key === "3" || key === "a";
  }
  return false;
}

export function useGlobalShortcuts(options: UseGlobalShortcutsOptions): void {
  const optRef = useRef(options);
  optRef.current = options;

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      const cur = optRef.current;
      if (cur.disabled || e.isComposing || e.keyCode === 229) return;
      const key = e.key.toLowerCase();
      if (e.ctrlKey || e.metaKey) {
        handleModChord(e, cur, key);
        return;
      }
      if (e.altKey) {
        handleAltChord(e, cur, key);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);
}
