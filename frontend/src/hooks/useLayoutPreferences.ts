import { useCallback, useEffect, useState } from "react";
import {
  readLayoutPrefsFromStorage,
  sanitizeLayoutPrefsV2,
  upsertRepoLayoutPrefs,
} from "./layoutPrefsMigration";
import {
  clampNumber,
  clampRatio,
  DEFAULT_LAYOUT_PREFS_V2,
  type InspectorTab,
  LAYOUT_PREFS_V2_KEY,
  type LayoutPreferences,
  type RepoLayoutPrefs,
  RIGHT_PANEL_DEFAULT_RATIO,
  RIGHT_PANEL_MAX_RATIO,
  RIGHT_PANEL_MIN_PX,
  RIGHT_PANEL_MIN_RATIO,
  SIDEBAR_DEFAULT_WIDTH,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
  TERMINAL_MIN_PX,
  type TerminalViewMode,
} from "./layoutPrefsSchema";

export {
  clampNumber,
  clampRatio,
  DEFAULT_LAYOUT_PREFS_V2,
  type InspectorTab,
  type LayoutPreferences,
  type RepoLayoutPrefs,
  type TerminalViewMode,
};

export const DEFAULT_LAYOUT_PREFS = DEFAULT_LAYOUT_PREFS_V2;

export interface ThreePaneGeometryInput {
  readonly viewportWidth: number;
  readonly sidebarOpen: boolean;
  readonly sidebarWidth: number;
  readonly terminalOpen: boolean;
  readonly rightPanelOpen: boolean;
  readonly rightPanelRatio: number;
  readonly wideInspector: boolean;
}

export interface ThreePaneGeometry {
  readonly effectiveSidebarOpen: boolean;
  readonly sidebarAutoCollapsed: boolean;
  readonly effectiveSidebarWidth: number;
  readonly maxSidebarWidth: number;
  readonly mainWidth: number;
  readonly rightPanelFullWidth: boolean;
  readonly showEmptyCanvas: boolean;
  readonly effectiveRightPanelWidth: number;
  readonly rightPanelMinPx: number;
  readonly rightPanelMaxPx: number;
}

export function computeMaxRightPanelWidth(viewportWidth?: number): number {
  const vw =
    viewportWidth ??
    (typeof window !== "undefined" && window.innerWidth > 0 ? window.innerWidth : 1440);
  return Math.max(TERMINAL_MIN_PX, Math.round(vw * 0.75));
}

export function computeEffectiveRightPanelMax(
  viewportWidth: number,
  leftSidebarWidth: number,
  terminalOpen = true,
): number {
  const vw = Number.isFinite(viewportWidth) && viewportWidth > 0 ? viewportWidth : 1440;
  const left = Number.isFinite(leftSidebarWidth) && leftSidebarWidth > 0 ? leftSidebarWidth : 0;
  if (!terminalOpen) return Math.max(RIGHT_PANEL_MIN_PX, vw - left);
  const centerLimit = vw - left - TERMINAL_MIN_PX;
  return Math.max(RIGHT_PANEL_MIN_PX, Math.min(Math.floor(vw * 0.75), centerLimit));
}

export function resolveEffectiveRightPanelWidth(
  viewportWidth: number,
  wideInspector: boolean,
  prefs: Pick<LayoutPreferences, "sidebarOpen" | "sidebarWidth" | "rightPanelWidth"> &
    Partial<Pick<LayoutPreferences, "terminalOpen" | "rightPanelRatio">>,
): number {
  const vw = Number.isFinite(viewportWidth) && viewportWidth > 0 ? viewportWidth : 1440;
  const left = wideInspector ? 0 : prefs.sidebarOpen ? prefs.sidebarWidth : 0;
  if (prefs.terminalOpen === false) return Math.max(RIGHT_PANEL_MIN_PX, vw - left);
  const maxRight = computeEffectiveRightPanelMax(vw, left, true);
  if (wideInspector) return clampNumber(Math.round(vw * 0.62), Math.min(480, maxRight), maxRight);
  return clampNumber(prefs.rightPanelWidth, Math.min(TERMINAL_MIN_PX, maxRight), maxRight);
}

function resolveSidebarCollapse(input: ThreePaneGeometryInput, vw: number) {
  if (input.wideInspector) return { effectiveSidebarOpen: false, sidebarAutoCollapsed: false };
  const minAll = SIDEBAR_MIN_WIDTH + TERMINAL_MIN_PX + RIGHT_PANEL_MIN_PX;
  const needCollapse =
    input.sidebarOpen && input.terminalOpen && input.rightPanelOpen && vw < minAll;
  return {
    effectiveSidebarOpen: needCollapse ? false : input.sidebarOpen,
    sidebarAutoCollapsed: needCollapse,
  };
}

function resolveMaxSidebarWidth(vw: number, termOpen: boolean, rightOpen: boolean): number {
  const reserved =
    termOpen && rightOpen
      ? TERMINAL_MIN_PX + RIGHT_PANEL_MIN_PX
      : termOpen || rightOpen
        ? RIGHT_PANEL_MIN_PX
        : 0;
  if (reserved === 0) return SIDEBAR_MAX_WIDTH;
  return Math.max(SIDEBAR_MIN_WIDTH, Math.min(SIDEBAR_MAX_WIDTH, vw - reserved));
}

export function resolveThreePaneGeometry(input: ThreePaneGeometryInput): ThreePaneGeometry {
  const vw =
    Number.isFinite(input.viewportWidth) && input.viewportWidth > 0 ? input.viewportWidth : 1440;
  const { effectiveSidebarOpen, sidebarAutoCollapsed } = resolveSidebarCollapse(input, vw);
  const maxSidebarWidth = resolveMaxSidebarWidth(vw, input.terminalOpen, input.rightPanelOpen);
  const effectiveSidebarWidth = effectiveSidebarOpen
    ? clampNumber(input.sidebarWidth, SIDEBAR_MIN_WIDTH, maxSidebarWidth, SIDEBAR_DEFAULT_WIDTH)
    : 0;
  const mainWidth = Math.max(RIGHT_PANEL_MIN_PX, vw - effectiveSidebarWidth);
  const rightPanelFullWidth = input.rightPanelOpen && !input.terminalOpen;
  const showEmptyCanvas = !input.terminalOpen && !input.rightPanelOpen;
  const rightPanelMinPx = rightPanelFullWidth
    ? mainWidth
    : Math.min(RIGHT_PANEL_MIN_PX, Math.floor(mainWidth * 0.5));
  const rightPanelMaxPx = rightPanelFullWidth
    ? mainWidth
    : Math.max(
        rightPanelMinPx,
        Math.min(Math.round(mainWidth * RIGHT_PANEL_MAX_RATIO), mainWidth - TERMINAL_MIN_PX),
      );
  const ratio = clampRatio(
    input.rightPanelRatio,
    RIGHT_PANEL_MIN_RATIO,
    RIGHT_PANEL_MAX_RATIO,
    RIGHT_PANEL_DEFAULT_RATIO,
  );
  const effectiveRightPanelWidth = rightPanelFullWidth
    ? mainWidth
    : input.wideInspector
      ? clampNumber(Math.round(vw * 0.62), Math.min(480, rightPanelMaxPx), rightPanelMaxPx)
      : clampNumber(Math.round(mainWidth * ratio), rightPanelMinPx, rightPanelMaxPx);

  return {
    effectiveSidebarOpen,
    sidebarAutoCollapsed,
    effectiveSidebarWidth,
    maxSidebarWidth,
    mainWidth,
    rightPanelFullWidth,
    showEmptyCanvas,
    effectiveRightPanelWidth,
    rightPanelMinPx,
    rightPanelMaxPx,
  };
}

export function useViewportWidth(): number {
  const [viewportWidth, setViewportWidth] = useState<number>(() =>
    typeof window !== "undefined" && window.innerWidth > 0 ? window.innerWidth : 1440,
  );
  useEffect(() => {
    const onResize = (): void => {
      if (window.innerWidth > 0) setViewportWidth(window.innerWidth);
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  return viewportWidth;
}

function persistV2Prefs(next: LayoutPreferences): void {
  try {
    window.localStorage.setItem(LAYOUT_PREFS_V2_KEY, JSON.stringify(next));
  } catch {
    // 忽略受限存储异常
  }
}

export function useLayoutPreferences() {
  const [prefs, setPrefs] = useState<LayoutPreferences>(() =>
    readLayoutPrefsFromStorage(typeof window !== "undefined" ? window.localStorage : null),
  );

  const patchPrefs = useCallback(
    (updater: (prev: LayoutPreferences) => LayoutPreferences): void => {
      setPrefs((prev) => {
        const next = sanitizeLayoutPrefsV2(updater(prev));
        persistV2Prefs(next);
        return next;
      });
    },
    [],
  );

  const patchRepoPrefs = useCallback(
    (repoRoot: string, patch: Partial<RepoLayoutPrefs>): void => {
      patchPrefs((prev) => ({
        ...prev,
        byRepo: upsertRepoLayoutPrefs(prev.byRepo, repoRoot, patch),
      }));
    },
    [patchPrefs],
  );

  const resetLayoutPrefs = useCallback((): void => {
    persistV2Prefs(DEFAULT_LAYOUT_PREFS_V2);
    setPrefs(DEFAULT_LAYOUT_PREFS_V2);
  }, []);

  const toggleAgentExpanded = useCallback(
    (agentId: string): void => {
      patchPrefs((prev) => {
        const exists = prev.expandedAgentIds.includes(agentId);
        const expandedAgentIds = exists
          ? prev.expandedAgentIds.filter((id) => id !== agentId)
          : [...prev.expandedAgentIds, agentId];
        return { ...prev, expandedAgentIds };
      });
    },
    [patchPrefs],
  );

  return { prefs, patchPrefs, patchRepoPrefs, resetLayoutPrefs, toggleAgentExpanded };
}

export type LayoutPreferencesHandle = ReturnType<typeof useLayoutPreferences>;
