import { useCallback, useEffect, useState } from "react";

const LAYOUT_PREFS_KEY = "ah.layoutPrefs.v1";

export type InspectorTab = "files" | "diff" | "log" | "preview";
export type TerminalViewMode = "grid" | "tabs";

export interface LayoutPreferences {
  readonly sidebarOpen: boolean;
  readonly sidebarWidth: number;
  readonly rightPanelOpen: boolean;
  readonly rightPanelWidth: number;
  readonly activeInspectorTab: InspectorTab;
  readonly expandedWorkspaceTree: boolean;
  readonly expandedRecentWorkspaces: boolean;
  readonly expandedTaskBoard: boolean;
  readonly expandedAgentIds: readonly string[];
  readonly viewMode: TerminalViewMode;
  readonly terminalFontSize: number;
}

export const DEFAULT_LAYOUT_PREFS: LayoutPreferences = {
  sidebarOpen: true,
  sidebarWidth: 280,
  rightPanelOpen: false,
  rightPanelWidth: 440,
  activeInspectorTab: "diff",
  expandedWorkspaceTree: true,
  expandedRecentWorkspaces: false,
  expandedTaskBoard: true,
  expandedAgentIds: [],
  viewMode: "grid",
  terminalFontSize: 13,
};

export function clampNumber(
  value: number,
  min: number,
  max: number,
  fallback: number = min,
): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.round(value)));
}

export function computeMaxRightPanelWidth(viewportWidth?: number): number {
  const viewport =
    viewportWidth ??
    (typeof window !== "undefined" && window.innerWidth > 0 ? window.innerWidth : 1440);
  return Math.max(320, Math.round(viewport * 0.75));
}

export function computeEffectiveRightPanelMax(
  viewportWidth: number,
  leftSidebarWidth: number,
): number {
  const vw = Number.isFinite(viewportWidth) && viewportWidth > 0 ? viewportWidth : 1440;
  const leftWidth =
    Number.isFinite(leftSidebarWidth) && leftSidebarWidth > 0 ? leftSidebarWidth : 0;
  return Math.max(300, Math.min(Math.floor(vw * 0.75), vw - leftWidth - 320));
}

export function resolveEffectiveRightPanelWidth(
  viewportWidth: number,
  wideInspector: boolean,
  prefs: Pick<LayoutPreferences, "sidebarOpen" | "sidebarWidth" | "rightPanelWidth">,
): number {
  const leftWidth = wideInspector ? 0 : prefs.sidebarOpen ? prefs.sidebarWidth : 0;
  const maxRight = computeEffectiveRightPanelMax(viewportWidth, leftWidth);
  if (wideInspector) {
    return clampNumber(Math.round(viewportWidth * 0.62), Math.min(480, maxRight), maxRight);
  }
  return clampNumber(prefs.rightPanelWidth, Math.min(320, maxRight), maxRight);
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

function sanitizeExpandedIds(rawIds: readonly string[]): readonly string[] {
  return Array.from(new Set(rawIds)).slice(0, 16);
}

function sanitizeLayoutPrefs(next: LayoutPreferences): LayoutPreferences {
  const maxRight = computeMaxRightPanelWidth();
  return {
    ...next,
    sidebarWidth: clampNumber(next.sidebarWidth, 240, 420, DEFAULT_LAYOUT_PREFS.sidebarWidth),
    rightPanelWidth: clampNumber(
      next.rightPanelWidth,
      320,
      maxRight,
      DEFAULT_LAYOUT_PREFS.rightPanelWidth,
    ),
    terminalFontSize: clampNumber(
      next.terminalFontSize,
      11,
      16,
      DEFAULT_LAYOUT_PREFS.terminalFontSize,
    ),
    expandedAgentIds: sanitizeExpandedIds(next.expandedAgentIds),
  };
}

function readBool(val: unknown, fallback: boolean): boolean {
  return typeof val === "boolean" ? val : fallback;
}

function readTab(val: unknown): InspectorTab {
  return val === "files" || val === "diff" || val === "log" || val === "preview" ? val : "diff";
}

function readLayoutPrefs(): LayoutPreferences {
  try {
    const raw = window.localStorage.getItem(LAYOUT_PREFS_KEY);
    if (!raw) return DEFAULT_LAYOUT_PREFS;
    const p = JSON.parse(raw) as Record<string, unknown>;
    const maxRight = computeMaxRightPanelWidth();
    return {
      sidebarOpen: readBool(p.sidebarOpen, DEFAULT_LAYOUT_PREFS.sidebarOpen),
      sidebarWidth: clampNumber(Number(p.sidebarWidth ?? 280), 240, 420, 280),
      rightPanelOpen: readBool(p.rightPanelOpen, DEFAULT_LAYOUT_PREFS.rightPanelOpen),
      rightPanelWidth: clampNumber(Number(p.rightPanelWidth ?? 440), 320, maxRight, 440),
      activeInspectorTab: readTab(p.activeInspectorTab),
      expandedWorkspaceTree: readBool(p.expandedWorkspaceTree, true),
      expandedRecentWorkspaces: readBool(p.expandedRecentWorkspaces, false),
      expandedTaskBoard: readBool(p.expandedTaskBoard, true),
      expandedAgentIds: Array.isArray(p.expandedAgentIds)
        ? sanitizeExpandedIds(
            p.expandedAgentIds.filter((item): item is string => typeof item === "string"),
          )
        : [],
      viewMode: p.viewMode === "tabs" ? "tabs" : "grid",
      terminalFontSize: clampNumber(Number(p.terminalFontSize ?? 13), 11, 16, 13),
    };
  } catch {
    return DEFAULT_LAYOUT_PREFS;
  }
}

export function useLayoutPreferences() {
  const [prefs, setPrefs] = useState<LayoutPreferences>(readLayoutPrefs);

  const patchPrefs = useCallback(
    (updater: (prev: LayoutPreferences) => LayoutPreferences): void => {
      setPrefs((prev) => {
        const next = sanitizeLayoutPrefs(updater(prev));
        try {
          window.localStorage.setItem(LAYOUT_PREFS_KEY, JSON.stringify(next));
        } catch {
          // 忽略受限存储异常
        }
        return next;
      });
    },
    [],
  );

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

  return { prefs, patchPrefs, toggleAgentExpanded };
}

export type LayoutPreferencesHandle = ReturnType<typeof useLayoutPreferences>;
