import {
  ALL_INSPECTOR_TABS,
  clampNumber,
  DESIGN_CARD_MAX_HEIGHT,
  DESIGN_CARD_MIN_HEIGHT,
  type InspectorTab,
  type PreviewFreeSize,
} from "./layoutPrefsSchema";

export const FILE_TREE_SNAP_COLLAPSE_PX = 110;
export const DIFF_SIDEBAR_SNAP_COLLAPSE_PX = 110;
export const PREVIEW_FREE_MIN_WIDTH = 280;
export const PREVIEW_FREE_MAX_WIDTH = 2400;
export const PREVIEW_FREE_MIN_HEIGHT = 240;
export const PREVIEW_FREE_MAX_HEIGHT = 1600;
export const DEFAULT_PREVIEW_FREE_SIZE: PreviewFreeSize = { width: 1024, height: 720 };

export function computeNextOpenedInspectorTabs(
  openTabs: readonly InspectorTab[],
  tab: InspectorTab,
): readonly InspectorTab[] {
  return openTabs.includes(tab) ? openTabs : [...openTabs, tab];
}

export function computeNextClosedInspectorTabs(
  openTabs: readonly InspectorTab[],
  activeTab: InspectorTab,
  target: InspectorTab,
): {
  readonly nextTabs: readonly InspectorTab[];
  readonly nextActiveTab: InspectorTab;
  readonly closedAll: boolean;
} {
  const closedIdx = openTabs.indexOf(target);
  if (closedIdx < 0) {
    return { nextTabs: openTabs, nextActiveTab: activeTab, closedAll: false };
  }
  const remaining = openTabs.filter((item) => item !== target);
  if (remaining.length === 0) {
    return { nextTabs: openTabs, nextActiveTab: activeTab, closedAll: true };
  }
  if (activeTab !== target) {
    return { nextTabs: remaining, nextActiveTab: activeTab, closedAll: false };
  }
  const nextActiveTab =
    remaining[Math.min(closedIdx, remaining.length - 1)] ?? remaining[0] ?? activeTab;
  return { nextTabs: remaining, nextActiveTab, closedAll: false };
}

export function getClosedInspectorTabs(openTabs: readonly InspectorTab[]): readonly InspectorTab[] {
  return ALL_INSPECTOR_TABS.filter((tab) => !openTabs.includes(tab));
}

export function clampDesignCardMaxHeight(containerHeightPx: number): number {
  if (!Number.isFinite(containerHeightPx) || containerHeightPx <= 0) {
    return DESIGN_CARD_MAX_HEIGHT;
  }
  const capped = Math.min(DESIGN_CARD_MAX_HEIGHT, Math.round(containerHeightPx * 0.55));
  return Math.max(DESIGN_CARD_MIN_HEIGHT, capped);
}

export interface MaximizeSnapshot {
  readonly region: "terminal" | "inspector";
  readonly prev: {
    readonly sidebarOpen: boolean;
    readonly terminalOpen: boolean;
    readonly rightPanelOpen: boolean;
  };
}

export function computeMaximizeToggle(
  current: {
    readonly sidebarOpen: boolean;
    readonly terminalOpen: boolean;
    readonly rightPanelOpen: boolean;
  },
  snapshot: MaximizeSnapshot | null,
  region: "terminal" | "inspector",
): {
  readonly nextSnapshot: MaximizeSnapshot | null;
  readonly patch: {
    readonly sidebarOpen: boolean;
    readonly terminalOpen: boolean;
    readonly rightPanelOpen: boolean;
  };
} {
  if (snapshot) {
    return { nextSnapshot: null, patch: snapshot.prev };
  }
  return {
    nextSnapshot: {
      region,
      prev: {
        sidebarOpen: current.sidebarOpen,
        terminalOpen: current.terminalOpen,
        rightPanelOpen: current.rightPanelOpen,
      },
    },
    patch:
      region === "inspector"
        ? { sidebarOpen: false, terminalOpen: false, rightPanelOpen: true }
        : { sidebarOpen: false, terminalOpen: true, rightPanelOpen: false },
  };
}

export function clampPreviewFreeSize(width: number, height: number): PreviewFreeSize {
  return {
    width: clampNumber(
      width,
      PREVIEW_FREE_MIN_WIDTH,
      PREVIEW_FREE_MAX_WIDTH,
      DEFAULT_PREVIEW_FREE_SIZE.width,
    ),
    height: clampNumber(
      height,
      PREVIEW_FREE_MIN_HEIGHT,
      PREVIEW_FREE_MAX_HEIGHT,
      DEFAULT_PREVIEW_FREE_SIZE.height,
    ),
  };
}
