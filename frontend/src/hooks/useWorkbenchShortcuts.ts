import { useEffect, useRef } from "react";

export interface UseWorkbenchShortcutsOptions {
  readonly hasOpenContextMenu: boolean;
  readonly isRenaming: boolean;
  readonly hasSecurityModal?: boolean;
  readonly hasNonSecurityModal: boolean;
  readonly modalBusy?: boolean;
  readonly isRightPanelOpen?: boolean;
  readonly hasDesignSelection?: boolean;
  readonly onToggleSidebar: () => void;
  readonly onToggleTerminal?: () => void;
  readonly onToggleRightPanel: () => void;
  readonly onToggleMaximizeRegion?: (region: "terminal" | "inspector") => void;
  readonly onCloseActiveEditorTab?: () => void;
  readonly onClearDesignSelection?: () => void;
  readonly onCycleTheme: () => void;
  readonly onStartRenameFocused: () => void;
  readonly onCloseContextMenu: () => void;
  readonly onCancelRename: () => void;
  readonly onCloseModals: () => void;
  readonly onCloseRightPanel?: () => void;
  readonly skipSidebarShortcut?: boolean;
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  const tag = target.tagName.toUpperCase();
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  return target instanceof HTMLElement && target.isContentEditable;
}

function isInsideCodeMirror(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest(".cm-editor") !== null;
}

function isInsideXterm(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest(".xterm") !== null;
}

function resolveMaximizeRegion(target: EventTarget | null): "terminal" | "inspector" {
  const activeEl = typeof document !== "undefined" ? document.activeElement : null;
  const el = target instanceof Element ? target : activeEl;
  return el?.closest("[data-right-inspector='true']") ? "inspector" : "terminal";
}

export function shouldTriggerF2Rename(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  if (isEditableElement(target) || isInsideXterm(target)) return false;
  return target.closest("[data-workspace-sidebar='true']") !== null;
}

function dispatchEscapeKey(e: KeyboardEvent, cur: UseWorkbenchShortcutsOptions): void {
  if (e.isComposing || e.keyCode === 229 || cur.hasSecurityModal) return;
  if (cur.hasOpenContextMenu) {
    cur.onCloseContextMenu();
    return;
  }
  if (cur.isRenaming) {
    cur.onCancelRename();
    return;
  }
  if (cur.hasNonSecurityModal) {
    if (!cur.modalBusy) cur.onCloseModals();
    return;
  }
  if (isEditableElement(e.target) || isInsideXterm(e.target)) return;
  if (cur.hasDesignSelection) cur.onClearDesignSelection?.();
}

function dispatchEditorAllowedShiftChord(
  e: KeyboardEvent,
  cur: UseWorkbenchShortcutsOptions,
  key: string,
): boolean {
  if (!e.shiftKey) return false;
  const blocked = isEditableElement(e.target) && !isInsideCodeMirror(e.target);
  if (blocked) return false;
  if (key === "f" && cur.onToggleMaximizeRegion) {
    e.preventDefault();
    cur.onToggleMaximizeRegion(resolveMaximizeRegion(e.target));
    return true;
  }
  if (key === "w" && cur.onCloseActiveEditorTab) {
    e.preventDefault();
    cur.onCloseActiveEditorTab();
    return true;
  }
  return false;
}

function dispatchPlainOrThemeChord(
  e: KeyboardEvent,
  cur: UseWorkbenchShortcutsOptions,
  key: string,
): boolean {
  if (e.shiftKey && key === "l") {
    e.preventDefault();
    cur.onCycleTheme();
    return true;
  }
  if (e.shiftKey) return false;
  if (key === "b" && !cur.skipSidebarShortcut) {
    e.preventDefault();
    cur.onToggleSidebar();
    return true;
  }
  if ((key === "`" || e.code === "Backquote") && cur.onToggleTerminal) {
    e.preventDefault();
    cur.onToggleTerminal();
    return true;
  }
  if (key === "j") {
    e.preventDefault();
    cur.onToggleRightPanel();
    return true;
  }
  return false;
}

function dispatchModifiedKey(e: KeyboardEvent, cur: UseWorkbenchShortcutsOptions): boolean {
  if (cur.hasSecurityModal || cur.hasNonSecurityModal) return false;
  const key = e.key.toLowerCase();
  if (dispatchEditorAllowedShiftChord(e, cur, key)) return true;
  if (isEditableElement(e.target)) return false;
  return dispatchPlainOrThemeChord(e, cur, key);
}

function dispatchShortcut(e: KeyboardEvent, cur: UseWorkbenchShortcutsOptions): void {
  if (e.key === "Escape") {
    dispatchEscapeKey(e, cur);
    return;
  }
  const mod = e.ctrlKey || e.metaKey;
  if (mod && !e.altKey) {
    dispatchModifiedKey(e, cur);
    return;
  }
  if (e.key === "F2" && !mod && !e.altKey && shouldTriggerF2Rename(e.target)) {
    e.preventDefault();
    cur.onStartRenameFocused();
  }
}

export function useWorkbenchShortcuts(options: UseWorkbenchShortcutsOptions): void {
  const optRef = useRef(options);
  optRef.current = options;

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent): void => dispatchShortcut(e, optRef.current);
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, []);
}
