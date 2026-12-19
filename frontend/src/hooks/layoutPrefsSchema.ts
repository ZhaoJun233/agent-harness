import type { StageMode } from "../types/agentOs";

export const LAYOUT_PREFS_V1_KEY = "ah.layoutPrefs.v1";
export const LEGACY_LAYOUT_PREFS_V2_KEY = "ah.layoutPrefs.v2";
export const LAYOUT_PREFS_V2_KEY = "lockbay.layoutPrefs.v2";
export const MAX_REPO_LAYOUT_ENTRIES = 16;

export const SIDEBAR_MIN_WIDTH = 180;
export const SIDEBAR_MAX_WIDTH = 480;
export const SIDEBAR_DEFAULT_WIDTH = 268;
export const SIDEBAR_SNAP_COLLAPSE_PX = 130;
export const SIDEBAR_TREE_MIN_RATIO = 0.2;
export const SIDEBAR_TREE_MAX_RATIO = 0.8;
export const SIDEBAR_TREE_DEFAULT_RATIO = 0.46;
export const RIGHT_PANEL_MIN_RATIO = 0.24;
export const RIGHT_PANEL_MAX_RATIO = 0.82;
export const RIGHT_PANEL_DEFAULT_RATIO = 0.42;
export const RIGHT_PANEL_MIN_PX = 300;
export const TERMINAL_MIN_PX = 320;
export const FILE_TREE_MIN_WIDTH = 160;
export const FILE_TREE_MAX_WIDTH = 360;
export const FILE_TREE_DEFAULT_WIDTH = 208;
export const DIFF_SIDEBAR_MIN_WIDTH = 160;
export const DIFF_SIDEBAR_MAX_WIDTH = 360;
export const DIFF_SIDEBAR_DEFAULT_WIDTH = 208;
export const DESIGN_CARD_MIN_HEIGHT = 160;
export const DESIGN_CARD_MAX_HEIGHT = 480;
export const DESIGN_CARD_DEFAULT_HEIGHT = 240;

export type InspectorTab = "files" | "diff" | "log" | "preview";
export type TerminalViewMode = "grid" | "tabs";
export type TerminalSplitDirection = "horizontal" | "vertical";
export type ThreePaneLayout = "left-main" | "top-main";
export const ALL_INSPECTOR_TABS: readonly InspectorTab[] = ["files", "diff", "log", "preview"];

export interface PreviewFreeSize {
  readonly width: number;
  readonly height: number;
}
export interface RepoLayoutPrefs {
  readonly openSlotIds: readonly string[];
  readonly splitDirection: TerminalSplitDirection;
  readonly threePaneLayout: ThreePaneLayout;
  readonly colRatio: number;
  readonly rowRatio: number;
}
export interface LayoutPreferences {
  readonly version: 2;
  readonly railOpen: boolean;
  readonly stageMode: StageMode;
  readonly sidebarOpen: boolean;
  readonly sidebarWidth: number;
  readonly sidebarTreeRatio: number;
  readonly terminalOpen: boolean;
  readonly rightPanelOpen: boolean;
  readonly rightPanelRatio: number;
  readonly rightPanelWidth: number;
  readonly openInspectorTabs: readonly InspectorTab[];
  readonly activeInspectorTab: InspectorTab;
  readonly fileTreeOpen: boolean;
  readonly fileTreeWidth: number;
  readonly diffSidebarOpen: boolean;
  readonly diffSidebarWidth: number;
  readonly designCardCollapsed: boolean;
  readonly designCardHeight: number;
  readonly previewFreeSize: PreviewFreeSize | null;
  readonly expandedWorkspaceTree: boolean;
  readonly expandedRecentWorkspaces: boolean;
  readonly expandedTaskBoard: boolean;
  readonly expandedLegacySlots: boolean;
  readonly expandedAgentIds: readonly string[];
  readonly viewMode: TerminalViewMode;
  readonly terminalFontSize: number;
  readonly byRepo: Readonly<Record<string, RepoLayoutPrefs>>;
}

export const DEFAULT_REPO_LAYOUT_PREFS: RepoLayoutPrefs = {
  openSlotIds: ["agent-1", "agent-2"],
  splitDirection: "horizontal",
  threePaneLayout: "left-main",
  colRatio: 0.5,
  rowRatio: 0.5,
};

export const DEFAULT_LAYOUT_PREFS_V2: LayoutPreferences = {
  version: 2,
  railOpen: true,
  stageMode: "chat",
  sidebarOpen: true,
  sidebarWidth: SIDEBAR_DEFAULT_WIDTH,
  sidebarTreeRatio: SIDEBAR_TREE_DEFAULT_RATIO,
  terminalOpen: true,
  rightPanelOpen: false,
  rightPanelRatio: RIGHT_PANEL_DEFAULT_RATIO,
  rightPanelWidth: 440,
  openInspectorTabs: ALL_INSPECTOR_TABS,
  activeInspectorTab: "diff",
  fileTreeOpen: true,
  fileTreeWidth: FILE_TREE_DEFAULT_WIDTH,
  diffSidebarOpen: true,
  diffSidebarWidth: DIFF_SIDEBAR_DEFAULT_WIDTH,
  designCardCollapsed: false,
  designCardHeight: DESIGN_CARD_DEFAULT_HEIGHT,
  previewFreeSize: null,
  expandedWorkspaceTree: true,
  expandedRecentWorkspaces: false,
  expandedTaskBoard: true,
  expandedLegacySlots: false,
  expandedAgentIds: [],
  viewMode: "grid",
  terminalFontSize: 13,
  byRepo: {},
};

export function clampNumber(value: number, min: number, max: number, fallback = min): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(Math.max(min, max), Math.max(min, Math.round(value)));
}

export function clampRatio(value: number, min: number, max: number, fallback = min): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.round(Math.min(Math.max(min, max), Math.max(min, value)) * 10000) / 10000;
}
