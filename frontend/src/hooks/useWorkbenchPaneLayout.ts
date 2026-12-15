import { useCallback, useState } from "react";
import {
  computeMaximizeToggle,
  computeNextOpenedInspectorTabs,
  type MaximizeSnapshot,
} from "./inspectorTabLayout";
import { upsertRepoLayoutPrefs } from "./layoutPrefsMigration";
import {
  clampNumber,
  clampRatio,
  DEFAULT_LAYOUT_PREFS_V2,
  RIGHT_PANEL_DEFAULT_RATIO,
  RIGHT_PANEL_MAX_RATIO,
  RIGHT_PANEL_MIN_PX,
  RIGHT_PANEL_MIN_RATIO,
  SIDEBAR_DEFAULT_WIDTH,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
} from "./layoutPrefsSchema";
import {
  computeNextClosedSlotIds,
  computeNextOpenedSlotIds,
  resolveRepoLayoutPrefs,
} from "./terminalSplitLayout";
import {
  type InspectorTab,
  type LayoutPreferencesHandle,
  resolveThreePaneGeometry,
  useViewportWidth,
} from "./useLayoutPreferences";
import { SLOT_IDS } from "./useWorkbenchLayout";

export function useWorkbenchPaneLayout(layout: LayoutPreferencesHandle) {
  const [wideInspector, setWideInspector] = useState(false);
  const [maximizedSnapshot, setMaximizedSnapshot] = useState<MaximizeSnapshot | null>(null);
  const viewportWidth = useViewportWidth();

  const geometry = resolveThreePaneGeometry({
    viewportWidth,
    sidebarOpen: layout.prefs.sidebarOpen,
    sidebarWidth: layout.prefs.sidebarWidth,
    terminalOpen: layout.prefs.terminalOpen,
    rightPanelOpen: layout.prefs.rightPanelOpen,
    rightPanelRatio: layout.prefs.rightPanelRatio,
    wideInspector,
  });

  const toggleWideInspector = useCallback(() => setWideInspector((prev) => !prev), []);

  const toggleMaximizeRegion = useCallback(
    (region: "terminal" | "inspector"): void => {
      setWideInspector(false);
      const { nextSnapshot, patch } = computeMaximizeToggle(
        layout.prefs,
        maximizedSnapshot,
        region,
      );
      setMaximizedSnapshot(nextSnapshot);
      layout.patchPrefs((prev) => ({ ...prev, ...patch }));
    },
    [layout, maximizedSnapshot],
  );

  const toggleSidebar = useCallback((): void => {
    setMaximizedSnapshot(null);
    if (wideInspector) {
      setWideInspector(false);
      layout.patchPrefs((prev) => ({ ...prev, sidebarOpen: true }));
      return;
    }
    if (geometry.sidebarAutoCollapsed) {
      layout.patchPrefs((prev) => ({ ...prev, sidebarOpen: true, rightPanelOpen: false }));
      return;
    }
    layout.patchPrefs((prev) => ({ ...prev, sidebarOpen: !prev.sidebarOpen }));
  }, [geometry.sidebarAutoCollapsed, layout, wideInspector]);

  const toggleTerminal = useCallback((): void => {
    setMaximizedSnapshot(null);
    if (layout.prefs.terminalOpen) setWideInspector(false);
    layout.patchPrefs((prev) => ({ ...prev, terminalOpen: !prev.terminalOpen }));
  }, [layout]);

  const toggleRightPanel = useCallback((): void => {
    setMaximizedSnapshot(null);
    if (layout.prefs.rightPanelOpen) setWideInspector(false);
    layout.patchPrefs((prev) => ({ ...prev, rightPanelOpen: !prev.rightPanelOpen }));
  }, [layout]);

  const closeRightPanel = useCallback((): void => {
    setMaximizedSnapshot(null);
    setWideInspector(false);
    layout.patchPrefs((prev) => ({ ...prev, rightPanelOpen: false }));
  }, [layout]);

  const commitSidebarWidth = useCallback(
    (widthPx: number): void => {
      layout.patchPrefs((prev) => ({
        ...prev,
        sidebarOpen: true,
        sidebarWidth: clampNumber(
          widthPx,
          SIDEBAR_MIN_WIDTH,
          SIDEBAR_MAX_WIDTH,
          SIDEBAR_DEFAULT_WIDTH,
        ),
      }));
    },
    [layout],
  );

  const collapseSidebar = useCallback(
    () => layout.patchPrefs((prev) => ({ ...prev, sidebarOpen: false })),
    [layout],
  );
  const resetSidebarWidth = useCallback(
    () => layout.patchPrefs((prev) => ({ ...prev, sidebarWidth: SIDEBAR_DEFAULT_WIDTH })),
    [layout],
  );

  const commitRightPanelWidth = useCallback(
    (widthPx: number): void => {
      setWideInspector(false);
      const scale = Math.max(RIGHT_PANEL_MIN_PX, geometry.mainWidth);
      const nextRatio = clampRatio(
        widthPx / scale,
        RIGHT_PANEL_MIN_RATIO,
        RIGHT_PANEL_MAX_RATIO,
        RIGHT_PANEL_DEFAULT_RATIO,
      );
      layout.patchPrefs((prev) => ({
        ...prev,
        rightPanelRatio: nextRatio,
        rightPanelWidth: clampNumber(widthPx, RIGHT_PANEL_MIN_PX, 2400, prev.rightPanelWidth),
      }));
    },
    [geometry.mainWidth, layout],
  );

  const resetRightPanelRatio = useCallback((): void => {
    setWideInspector(false);
    layout.patchPrefs((prev) => ({
      ...prev,
      rightPanelRatio: RIGHT_PANEL_DEFAULT_RATIO,
      rightPanelWidth: DEFAULT_LAYOUT_PREFS_V2.rightPanelWidth,
    }));
  }, [layout]);

  const openTerminalCanvas = useCallback((): void => {
    setMaximizedSnapshot(null);
    layout.patchPrefs((p) =>
      p.terminalOpen && p.stageMode !== "chat"
        ? p
        : { ...p, terminalOpen: true, stageMode: p.stageMode === "chat" ? "cli" : p.stageMode },
    );
  }, [layout]);

  const openInspectorSurface = useCallback(
    (tab: InspectorTab): void => {
      setMaximizedSnapshot(null);
      layout.patchPrefs((prev) => ({
        ...prev,
        rightPanelOpen: true,
        openInspectorTabs: computeNextOpenedInspectorTabs(prev.openInspectorTabs, tab),
        activeInspectorTab: tab,
      }));
    },
    [layout],
  );

  const clearWideInspector = useCallback(() => setWideInspector(false), []);
  const resetLayout = useCallback((): void => {
    setMaximizedSnapshot(null);
    setWideInspector(false);
    layout.resetLayoutPrefs();
  }, [layout]);

  const openSlot = useCallback(
    (repoRoot: string | null, fallbackPaneCount: number, agentId?: string): string | null => {
      const current = resolveRepoLayoutPrefs(layout.prefs.byRepo, repoRoot, fallbackPaneCount);
      const { nextIds, openedId } = computeNextOpenedSlotIds(current.openSlotIds, agentId);
      layout.patchPrefs((prev) => ({
        ...prev,
        terminalOpen: true,
        byRepo: repoRoot
          ? upsertRepoLayoutPrefs(prev.byRepo, repoRoot, { openSlotIds: nextIds })
          : prev.byRepo,
      }));
      return openedId;
    },
    [layout],
  );

  const hideSlot = useCallback(
    (repoRoot: string | null, fallbackPaneCount: number, agentId: string): readonly string[] => {
      const current = resolveRepoLayoutPrefs(layout.prefs.byRepo, repoRoot, fallbackPaneCount);
      const remaining = computeNextClosedSlotIds(current.openSlotIds, agentId);
      if (remaining.length === 0) {
        setWideInspector(false);
        layout.patchPrefs((prev) => ({ ...prev, terminalOpen: false }));
        return [];
      }
      if (repoRoot) layout.patchRepoPrefs(repoRoot, { openSlotIds: remaining });
      return remaining;
    },
    [layout],
  );

  const setRepoPaneCount = useCallback(
    (repoRoot: string | null, count: number): void => {
      const nextIds = SLOT_IDS.slice(0, clampNumber(count, 1, 4, 2));
      layout.patchPrefs((prev) => ({
        ...prev,
        terminalOpen: true,
        stageMode: prev.stageMode === "chat" ? "cli" : prev.stageMode,
        byRepo: repoRoot
          ? upsertRepoLayoutPrefs(prev.byRepo, repoRoot, { openSlotIds: nextIds })
          : prev.byRepo,
      }));
    },
    [layout],
  );

  return {
    wideInspector,
    maximizedRegion: maximizedSnapshot?.region ?? null,
    ...geometry,
    toggleWideInspector,
    toggleMaximizeRegion,
    toggleSidebar,
    toggleTerminal,
    toggleRightPanel,
    closeRightPanel,
    commitSidebarWidth,
    collapseSidebar,
    resetSidebarWidth,
    commitRightPanelWidth,
    resetRightPanelRatio,
    openTerminalCanvas,
    openInspectorSurface,
    clearWideInspector,
    resetLayout,
    openSlot,
    hideSlot,
    setRepoPaneCount,
  };
}

export type WorkbenchPaneLayout = ReturnType<typeof useWorkbenchPaneLayout>;
