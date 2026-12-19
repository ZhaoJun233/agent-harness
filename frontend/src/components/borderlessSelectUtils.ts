import type { CSSProperties } from "react";

export interface SelectOption {
  readonly value: string;
  readonly label: string;
  readonly disabled?: boolean;
}

export interface MenuCoords {
  readonly style: CSSProperties;
  readonly flipUp: boolean;
}

export const OPEN_KEYS = new Set(["ArrowDown", "ArrowUp", "Enter", " "]);

const MENU_GAP_PX = 6;
const VIEWPORT_PAD_PX = 8;
const MAX_MENU_HEIGHT_PX = 240;

function findNextEnabledIndex(
  options: readonly SelectOption[],
  start: number,
  step: 1 | -1,
): number {
  const len = options.length;
  for (let i = 0; i < len; i += 1) {
    const idx = (start + step * (i + 1) + len) % len;
    if (!options[idx]?.disabled) return idx;
  }
  return -1;
}

export function findFirstEnabledIndex(options: readonly SelectOption[], fromEnd = false): number {
  const indices = options.map((_, idx) => idx);
  if (fromEnd) indices.reverse();
  return indices.find((idx) => !options[idx]?.disabled) ?? -1;
}

export function resolveNavigationIndex(
  key: string,
  options: readonly SelectOption[],
  currentIdx: number,
): number | null {
  if (key === "ArrowDown") return findNextEnabledIndex(options, currentIdx, 1);
  if (key === "ArrowUp") return findNextEnabledIndex(options, currentIdx, -1);
  if (key === "Home") return findFirstEnabledIndex(options, false);
  if (key === "End") return findFirstEnabledIndex(options, true);
  return null;
}

export function computeMenuCoords(
  trigger: HTMLElement | null,
  optionCount: number,
  menuAlign: "left" | "right",
): MenuCoords {
  if (!trigger || typeof window === "undefined") {
    return { flipUp: false, style: { position: "fixed", top: 0, left: 0, minWidth: 144 } };
  }
  const rect = trigger.getBoundingClientRect();
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const estimatedH = Math.min(MAX_MENU_HEIGHT_PX, Math.max(40, optionCount * 32 + 12));
  const spaceBelow = vh - rect.bottom - MENU_GAP_PX - VIEWPORT_PAD_PX;
  const spaceAbove = rect.top - MENU_GAP_PX - VIEWPORT_PAD_PX;
  const flipUp = spaceBelow < estimatedH && spaceAbove > spaceBelow;
  const minWidth = Math.max(144, Math.round(rect.width));
  const maxHeight = Math.min(MAX_MENU_HEIGHT_PX, Math.max(80, flipUp ? spaceAbove : spaceBelow));
  const vertical = flipUp
    ? { bottom: Math.max(VIEWPORT_PAD_PX, vh - rect.top + MENU_GAP_PX) }
    : { top: Math.max(VIEWPORT_PAD_PX, Math.min(vh - VIEWPORT_PAD_PX, rect.bottom + MENU_GAP_PX)) };
  const horizontal =
    menuAlign === "right"
      ? {
          right: Math.max(
            VIEWPORT_PAD_PX,
            Math.min(vw - minWidth - VIEWPORT_PAD_PX, vw - rect.right),
          ),
        }
      : { left: Math.max(VIEWPORT_PAD_PX, Math.min(rect.left, vw - minWidth - VIEWPORT_PAD_PX)) };
  return {
    flipUp,
    style: { position: "fixed", ...vertical, ...horizontal, minWidth, maxHeight },
  };
}

export function optionRowClass(isSelected: boolean, isActive: boolean): string {
  if (isSelected) return "bg-[var(--bg-card)] font-medium text-[var(--text-primary)]";
  if (isActive) return "bg-[var(--bg-card)]/70 text-[var(--text-primary)]";
  return "text-[var(--text-secondary)] hover:bg-[var(--bg-card)]/70 hover:text-[var(--text-primary)]";
}

export function resolvePortalContainer(trigger: HTMLElement | null): Element | null {
  if (typeof document === "undefined") return null;
  return trigger?.closest("dialog[open]") ?? document.body;
}
