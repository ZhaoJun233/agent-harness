import { useEffect, useRef } from "react";

export interface UseWorkbenchShortcutsOptions {
  readonly hasOpenContextMenu: boolean;
  readonly isRenaming: boolean;
  readonly hasSecurityModal?: boolean;
  readonly hasNonSecurityModal: boolean;
  readonly modalBusy?: boolean;
  readonly isRightPanelOpen: boolean;
  readonly onToggleSidebar: () => void;
  readonly onToggleRightPanel: () => void;
  readonly onCycleTheme: () => void;
  readonly onStartRenameFocused: () => void;
  readonly onCloseContextMenu: () => void;
  readonly onCancelRename: () => void;
  readonly onCloseModals: () => void;
  readonly onCloseRightPanel: () => void;
}

export function shouldTriggerF2Rename(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  const tag = target.tagName.toUpperCase();
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return false;
  if (target instanceof HTMLElement && target.isContentEditable) return false;
  if (target.closest(".xterm") !== null) return false;
  return target.closest("[data-workspace-sidebar='true']") !== null;
}

function dispatchEscapeKey(e: KeyboardEvent, cur: UseWorkbenchShortcutsOptions): void {
  if (cur.hasSecurityModal) return;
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
  if (e.target instanceof Element && e.target.closest(".xterm") !== null) return;
  if (cur.isRightPanelOpen) cur.onCloseRightPanel();
}

function dispatchModifiedKey(e: KeyboardEvent, cur: UseWorkbenchShortcutsOptions): boolean {
  const key = e.key.toLowerCase();
  if (!e.shiftKey && key === "b") {
    e.preventDefault();
    cur.onToggleSidebar();
    return true;
  }
  if (!e.shiftKey && key === "j") {
    e.preventDefault();
    cur.onToggleRightPanel();
    return true;
  }
  if (e.shiftKey && key === "l") {
    e.preventDefault();
    cur.onCycleTheme();
    return true;
  }
  return false;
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
