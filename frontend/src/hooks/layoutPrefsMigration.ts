import {
  ALL_INSPECTOR_TABS,
  clampNumber,
  clampRatio,
  DEFAULT_LAYOUT_PREFS_V2,
  DEFAULT_REPO_LAYOUT_PREFS,
  DESIGN_CARD_MAX_HEIGHT,
  DESIGN_CARD_MIN_HEIGHT,
  DIFF_SIDEBAR_MAX_WIDTH,
  DIFF_SIDEBAR_MIN_WIDTH,
  FILE_TREE_MAX_WIDTH,
  FILE_TREE_MIN_WIDTH,
  type InspectorTab,
  LAYOUT_PREFS_V1_KEY,
  LAYOUT_PREFS_V2_KEY,
  type LayoutPreferences,
  LEGACY_LAYOUT_PREFS_V2_KEY,
  MAX_REPO_LAYOUT_ENTRIES,
  type PreviewFreeSize,
  type RepoLayoutPrefs,
  RIGHT_PANEL_DEFAULT_RATIO,
  RIGHT_PANEL_MAX_RATIO,
  RIGHT_PANEL_MIN_PX,
  RIGHT_PANEL_MIN_RATIO,
  SIDEBAR_DEFAULT_WIDTH,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
  SIDEBAR_TREE_MAX_RATIO,
  SIDEBAR_TREE_MIN_RATIO,
  TERMINAL_MIN_PX,
} from "./layoutPrefsSchema";

const VALID_TABS = new Set<InspectorTab>(ALL_INSPECTOR_TABS);
const isTab = (v: unknown): v is InspectorTab =>
  typeof v === "string" && VALID_TABS.has(v as InspectorTab);

const BOOL_KEYS = [
  "railOpen",
  "sidebarOpen",
  "terminalOpen",
  "rightPanelOpen",
  "fileTreeOpen",
  "diffSidebarOpen",
  "designCardCollapsed",
  "expandedWorkspaceTree",
  "expandedRecentWorkspaces",
  "expandedTaskBoard",
  "expandedLegacySlots",
] as const;

const NUM_BOUNDS: ReadonlyArray<readonly [keyof LayoutPreferences, number, number]> = [
  ["sidebarWidth", SIDEBAR_MIN_WIDTH, SIDEBAR_MAX_WIDTH],
  ["rightPanelWidth", RIGHT_PANEL_MIN_PX, 2400],
  ["fileTreeWidth", FILE_TREE_MIN_WIDTH, FILE_TREE_MAX_WIDTH],
  ["diffSidebarWidth", DIFF_SIDEBAR_MIN_WIDTH, DIFF_SIDEBAR_MAX_WIDTH],
  ["designCardHeight", DESIGN_CARD_MIN_HEIGHT, DESIGN_CARD_MAX_HEIGHT],
  ["terminalFontSize", 11, 16],
];

const RATIO_BOUNDS: ReadonlyArray<readonly [keyof LayoutPreferences, number, number]> = [
  ["sidebarTreeRatio", SIDEBAR_TREE_MIN_RATIO, SIDEBAR_TREE_MAX_RATIO],
  ["rightPanelRatio", RIGHT_PANEL_MIN_RATIO, RIGHT_PANEL_MAX_RATIO],
];

function sanitizeFreeSize(raw: unknown): PreviewFreeSize | null {
  if (!raw || typeof raw !== "object") return null;
  const { width, height } = raw as Record<string, unknown>;
  const w = Number(width);
  const h = Number(height);
  if (!Number.isFinite(w) || !Number.isFinite(h)) return null;
  return { width: clampNumber(w, 280, 2400, 1024), height: clampNumber(h, 240, 1600, 720) };
}

function sanitizeRepoLayoutPrefs(
  raw: Partial<RepoLayoutPrefs> | Record<string, unknown>,
): RepoLayoutPrefs {
  const rec = raw as Record<string, unknown>;
  const slots = Array.isArray(rec.openSlotIds)
    ? rec.openSlotIds.filter((s): s is string => typeof s === "string" && s.length > 0)
    : [];
  const openSlotIds = Array.from(new Set(slots)).slice(0, 4);
  const d = DEFAULT_REPO_LAYOUT_PREFS;
  return {
    openSlotIds: openSlotIds.length > 0 ? openSlotIds : d.openSlotIds,
    splitDirection: rec.splitDirection === "vertical" ? "vertical" : "horizontal",
    threePaneLayout: rec.threePaneLayout === "top-main" ? "top-main" : "left-main",
    colRatio: clampRatio(Number(rec.colRatio ?? d.colRatio), 0.2, 0.8, d.colRatio),
    rowRatio: clampRatio(Number(rec.rowRatio ?? d.rowRatio), 0.2, 0.8, d.rowRatio),
  };
}

function sanitizeByRepo(raw: unknown): Readonly<Record<string, RepoLayoutPrefs>> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, RepoLayoutPrefs> = {};
  for (const [repo, val] of Object.entries(raw as Record<string, unknown>).slice(
    -MAX_REPO_LAYOUT_ENTRIES,
  )) {
    if (repo && val && typeof val === "object" && !Array.isArray(val))
      out[repo] = sanitizeRepoLayoutPrefs(val as Record<string, unknown>);
  }
  return out;
}

function copyClampedFields(r: Record<string, unknown>, out: Record<string, unknown>): void {
  for (const key of BOOL_KEYS) {
    if (typeof r[key] === "boolean") out[key] = r[key];
  }
  for (const [key, lo, hi] of NUM_BOUNDS) {
    const fb = DEFAULT_LAYOUT_PREFS_V2[key] as number;
    out[key] = clampNumber(Number(r[key] ?? fb), lo, hi, fb);
  }
  for (const [key, lo, hi] of RATIO_BOUNDS) {
    const fb = DEFAULT_LAYOUT_PREFS_V2[key] as number;
    out[key] = clampRatio(Number(r[key] ?? fb), lo, hi, fb);
  }
}

function sanitizeRecordToV2(r: Record<string, unknown>): LayoutPreferences {
  const out: Record<string, unknown> = { ...DEFAULT_LAYOUT_PREFS_V2 };
  copyClampedFields(r, out);
  const tabsRaw = Array.isArray(r.openInspectorTabs)
    ? Array.from(new Set(r.openInspectorTabs.filter(isTab)))
    : [];
  const openTabs = tabsRaw.length > 0 ? tabsRaw : ALL_INSPECTOR_TABS;
  out.openInspectorTabs = openTabs;
  out.activeInspectorTab =
    isTab(r.activeInspectorTab) && openTabs.includes(r.activeInspectorTab)
      ? r.activeInspectorTab
      : (openTabs[0] ?? "diff");
  out.expandedAgentIds = Array.isArray(r.expandedAgentIds)
    ? Array.from(
        new Set(r.expandedAgentIds.filter((x): x is string => typeof x === "string")),
      ).slice(0, 16)
    : [];
  out.previewFreeSize = sanitizeFreeSize(r.previewFreeSize);
  out.stageMode = r.stageMode === "cli" || r.stageMode === "split" ? r.stageMode : "chat";
  out.viewMode = r.viewMode === "tabs" ? "tabs" : "grid";
  out.byRepo = sanitizeByRepo(r.byRepo);
  return out as unknown as LayoutPreferences;
}

export const sanitizeLayoutPrefsV2 = (next: LayoutPreferences): LayoutPreferences =>
  sanitizeRecordToV2(next as unknown as Record<string, unknown>);

function migrateLayoutPrefsV1ToV2(
  rawV1: Record<string, unknown>,
  viewportWidth = 1440,
): LayoutPreferences {
  const vw = Number.isFinite(viewportWidth) && viewportWidth > 0 ? viewportWidth : 1440;
  const sidebarOpen =
    typeof rawV1.sidebarOpen === "boolean"
      ? rawV1.sidebarOpen
      : DEFAULT_LAYOUT_PREFS_V2.sidebarOpen;
  const sidebarWidth = clampNumber(
    Number(rawV1.sidebarWidth ?? 280),
    SIDEBAR_MIN_WIDTH,
    SIDEBAR_MAX_WIDTH,
    SIDEBAR_DEFAULT_WIDTH,
  );
  const rawRight = Number(rawV1.rightPanelWidth ?? DEFAULT_LAYOUT_PREFS_V2.rightPanelWidth);
  const rightPanelWidth = clampNumber(rawRight, RIGHT_PANEL_MIN_PX, 2400, 440);
  const mainWidth = Math.max(TERMINAL_MIN_PX, vw - (sidebarOpen ? sidebarWidth : 0));
  const rightPanelRatio = clampRatio(
    Number.isFinite(rawRight) ? rightPanelWidth / mainWidth : RIGHT_PANEL_DEFAULT_RATIO,
    RIGHT_PANEL_MIN_RATIO,
    RIGHT_PANEL_MAX_RATIO,
    RIGHT_PANEL_DEFAULT_RATIO,
  );
  return sanitizeRecordToV2({
    ...rawV1,
    sidebarOpen,
    sidebarWidth,
    rightPanelWidth,
    rightPanelRatio,
  });
}

function tryParseRecord(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null;
  const parsed = JSON.parse(raw) as unknown;
  return parsed && typeof parsed === "object" && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : null;
}

function saveMigratedV2(storage: Storage, prefs: LayoutPreferences): void {
  try {
    storage.setItem(LAYOUT_PREFS_V2_KEY, JSON.stringify(prefs));
  } catch {
    // 忽略受限存储异常
  }
}

export function readLayoutPrefsFromStorage(
  storage: Storage | null,
  viewportWidth?: number,
): LayoutPreferences {
  if (!storage) return DEFAULT_LAYOUT_PREFS_V2;
  try {
    const primaryV2 = tryParseRecord(storage.getItem(LAYOUT_PREFS_V2_KEY));
    if (primaryV2) return sanitizeRecordToV2(primaryV2);
    // 首次加载平滑迁移旧 ah.layoutPrefs.v2 -> lockbay.layoutPrefs.v2，保留用户分屏比例与仓级配置。
    const legacyV2 = tryParseRecord(storage.getItem(LEGACY_LAYOUT_PREFS_V2_KEY));
    if (legacyV2) {
      const migrated = sanitizeRecordToV2(legacyV2);
      saveMigratedV2(storage, migrated);
      return migrated;
    }
    const v1Obj = tryParseRecord(storage.getItem(LAYOUT_PREFS_V1_KEY));
    if (!v1Obj) return DEFAULT_LAYOUT_PREFS_V2;
    const migrated = migrateLayoutPrefsV1ToV2(v1Obj, viewportWidth);
    saveMigratedV2(storage, migrated);
    return migrated;
  } catch {
    return DEFAULT_LAYOUT_PREFS_V2;
  }
}

export function upsertRepoLayoutPrefs(
  byRepo: Readonly<Record<string, RepoLayoutPrefs>>,
  repoRoot: string,
  patch: Partial<RepoLayoutPrefs>,
): Readonly<Record<string, RepoLayoutPrefs>> {
  if (!repoRoot) return byRepo;
  const updated = sanitizeRepoLayoutPrefs({
    ...(byRepo[repoRoot] ?? DEFAULT_REPO_LAYOUT_PREFS),
    ...patch,
  });
  const entries = Object.entries(byRepo).filter(([k]) => k !== repoRoot);
  return {
    ...Object.fromEntries(entries.slice(-(MAX_REPO_LAYOUT_ENTRIES - 1))),
    [repoRoot]: updated,
  };
}
