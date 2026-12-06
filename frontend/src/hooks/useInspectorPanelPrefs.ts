import { useCallback } from "react";
import {
  clampDesignCardMaxHeight,
  clampPreviewFreeSize,
  computeNextClosedInspectorTabs,
  computeNextOpenedInspectorTabs,
  DEFAULT_PREVIEW_FREE_SIZE,
} from "./inspectorTabLayout";
import {
  clampNumber,
  DESIGN_CARD_DEFAULT_HEIGHT,
  DESIGN_CARD_MIN_HEIGHT,
  DIFF_SIDEBAR_DEFAULT_WIDTH,
  DIFF_SIDEBAR_MAX_WIDTH,
  DIFF_SIDEBAR_MIN_WIDTH,
  FILE_TREE_DEFAULT_WIDTH,
  FILE_TREE_MAX_WIDTH,
  FILE_TREE_MIN_WIDTH,
  type InspectorTab,
  type PreviewFreeSize,
} from "./layoutPrefsSchema";
import type { LayoutPreferencesHandle } from "./useLayoutPreferences";

export interface InspectorPanelCallbacks {
  readonly onClosePreview?: () => void;
  readonly onClosedAll?: () => void;
}

export function useInspectorPanelPrefs(
  layout: LayoutPreferencesHandle,
  callbacks?: InspectorPanelCallbacks,
) {
  const selectTab = useCallback(
    (tab: InspectorTab): void => {
      layout.patchPrefs((prev) => ({
        ...prev,
        openInspectorTabs: computeNextOpenedInspectorTabs(prev.openInspectorTabs, tab),
        activeInspectorTab: tab,
      }));
    },
    [layout],
  );

  const openTab = useCallback(
    (tab: InspectorTab): void => {
      layout.patchPrefs((prev) => ({
        ...prev,
        rightPanelOpen: true,
        openInspectorTabs: computeNextOpenedInspectorTabs(prev.openInspectorTabs, tab),
        activeInspectorTab: tab,
      }));
    },
    [layout],
  );

  const closeTab = useCallback(
    (tab: InspectorTab): void => {
      if (tab === "preview") callbacks?.onClosePreview?.();
      const { nextTabs, nextActiveTab, closedAll } = computeNextClosedInspectorTabs(
        layout.prefs.openInspectorTabs,
        layout.prefs.activeInspectorTab,
        tab,
      );
      if (closedAll) {
        callbacks?.onClosedAll?.();
        layout.patchPrefs((prev) => ({ ...prev, rightPanelOpen: false }));
        return;
      }
      layout.patchPrefs((prev) => ({
        ...prev,
        openInspectorTabs: nextTabs,
        activeInspectorTab: nextActiveTab,
      }));
    },
    [callbacks, layout],
  );

  const toggleFileTree = useCallback((): void => {
    layout.patchPrefs((prev) => ({ ...prev, fileTreeOpen: !prev.fileTreeOpen }));
  }, [layout]);

  const collapseFileTree = useCallback((): void => {
    layout.patchPrefs((prev) => ({ ...prev, fileTreeOpen: false }));
  }, [layout]);

  const commitFileTreeWidth = useCallback(
    (widthPx: number): void => {
      layout.patchPrefs((prev) => ({
        ...prev,
        fileTreeOpen: true,
        fileTreeWidth: clampNumber(
          widthPx,
          FILE_TREE_MIN_WIDTH,
          FILE_TREE_MAX_WIDTH,
          FILE_TREE_DEFAULT_WIDTH,
        ),
      }));
    },
    [layout],
  );

  const resetFileTreeWidth = useCallback((): void => {
    layout.patchPrefs((prev) => ({ ...prev, fileTreeWidth: FILE_TREE_DEFAULT_WIDTH }));
  }, [layout]);

  const toggleDiffSidebar = useCallback((): void => {
    layout.patchPrefs((prev) => ({ ...prev, diffSidebarOpen: !prev.diffSidebarOpen }));
  }, [layout]);

  const collapseDiffSidebar = useCallback((): void => {
    layout.patchPrefs((prev) => ({ ...prev, diffSidebarOpen: false }));
  }, [layout]);

  const commitDiffSidebarWidth = useCallback(
    (widthPx: number): void => {
      layout.patchPrefs((prev) => ({
        ...prev,
        diffSidebarOpen: true,
        diffSidebarWidth: clampNumber(
          widthPx,
          DIFF_SIDEBAR_MIN_WIDTH,
          DIFF_SIDEBAR_MAX_WIDTH,
          DIFF_SIDEBAR_DEFAULT_WIDTH,
        ),
      }));
    },
    [layout],
  );

  const resetDiffSidebarWidth = useCallback((): void => {
    layout.patchPrefs((prev) => ({ ...prev, diffSidebarWidth: DIFF_SIDEBAR_DEFAULT_WIDTH }));
  }, [layout]);

  const toggleDesignCardCollapsed = useCallback((): void => {
    layout.patchPrefs((prev) => ({ ...prev, designCardCollapsed: !prev.designCardCollapsed }));
  }, [layout]);

  const commitDesignCardHeight = useCallback(
    (heightPx: number, containerHeightPx = 0): void => {
      const maxH = clampDesignCardMaxHeight(containerHeightPx);
      layout.patchPrefs((prev) => ({
        ...prev,
        designCardCollapsed: false,
        designCardHeight: clampNumber(
          heightPx,
          DESIGN_CARD_MIN_HEIGHT,
          maxH,
          DESIGN_CARD_DEFAULT_HEIGHT,
        ),
      }));
    },
    [layout],
  );

  const resetDesignCardHeight = useCallback((): void => {
    layout.patchPrefs((prev) => ({ ...prev, designCardHeight: DESIGN_CARD_DEFAULT_HEIGHT }));
  }, [layout]);

  const commitPreviewFreeSize = useCallback(
    (nextSize: PreviewFreeSize): void => {
      const clamped = clampPreviewFreeSize(nextSize.width, nextSize.height);
      layout.patchPrefs((prev) => ({ ...prev, previewFreeSize: clamped }));
    },
    [layout],
  );

  const resetPreviewFreeSize = useCallback((): void => {
    layout.patchPrefs((prev) => ({ ...prev, previewFreeSize: DEFAULT_PREVIEW_FREE_SIZE }));
  }, [layout]);

  return {
    selectTab,
    openTab,
    closeTab,
    toggleFileTree,
    collapseFileTree,
    commitFileTreeWidth,
    resetFileTreeWidth,
    toggleDiffSidebar,
    collapseDiffSidebar,
    commitDiffSidebarWidth,
    resetDiffSidebarWidth,
    toggleDesignCardCollapsed,
    commitDesignCardHeight,
    resetDesignCardHeight,
    commitPreviewFreeSize,
    resetPreviewFreeSize,
  };
}

export type InspectorPanelPrefs = ReturnType<typeof useInspectorPanelPrefs>;
