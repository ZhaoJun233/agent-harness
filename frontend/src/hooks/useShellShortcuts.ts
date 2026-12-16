import { useState } from "react";
import type { CodeEditorHandle } from "./useCodeEditor";
import { useGlobalShortcuts } from "./useGlobalShortcuts";
import type { usePreviewSession } from "./usePreviewSession";
import type { useSecondaryRoute } from "./useSecondaryRoute";
import type { ThemePreferenceState } from "./useThemePreference";
import type { WorkbenchPaneLayout } from "./useWorkbenchPaneLayout";
import { useWorkbenchShortcuts } from "./useWorkbenchShortcuts";
import {
  computeModalBusy,
  isInspectorTabActive,
  resolveMaximizeTarget,
  type SlotActionDeps,
} from "./workbenchSlotActions";

interface Options extends Pick<SlotActionDeps, "state" | "actions" | "prefs" | "layout"> {
  readonly pane: WorkbenchPaneLayout;
  readonly codeEditor: CodeEditorHandle;
  readonly previewSession: ReturnType<typeof usePreviewSession>;
  readonly theme: ThemePreferenceState;
  readonly route: ReturnType<typeof useSecondaryRoute>;
}

export function useShellShortcuts(options: Options) {
  const { state, actions, prefs, layout, pane, theme, codeEditor, previewSession, route } = options;
  const [contextMenuOpen, setContextMenuOpen] = useState(false);
  const [closeActiveEditorTabSeq, setCloseActiveEditorTabSeq] = useState(0);
  const hasSecurityModal =
    (!route.covered && layout.prefs.stageMode === "cli" && state.approvals.length > 0) ||
    state.closeGuard.closeConfirmOpen;
  const blocked = route.covered || route.paletteOpen;
  useGlobalShortcuts({
    disabled: hasSecurityModal || prefs.taskFormMode !== null || prefs.pickerOpen,
    onCommandPalette: route.togglePalette,
    onToggleSettings: route.toggleSettings,
    onToggleSidebar: blocked ? undefined : pane.toggleSidebar,
    onToggleInspector: blocked ? undefined : pane.toggleRightPanel,
    onSelectStageMode: route.selectStageMode,
    onFocusApproval: route.focusApproval,
    onCycleTheme: theme.cycleTheme,
  });
  useWorkbenchShortcuts({
    disabled: blocked,
    hasOpenContextMenu: contextMenuOpen,
    isRenaming: prefs.renameTarget !== null,
    hasSecurityModal,
    hasNonSecurityModal: prefs.taskFormMode !== null || prefs.pickerOpen,
    modalBusy: computeModalBusy(actions, state.activeWorkspaceId),
    hasDesignSelection: previewSession.selection !== null,
    skipSidebarShortcut: true,
    onToggleSidebar: pane.toggleSidebar,
    onToggleTerminal: pane.toggleTerminal,
    onToggleRightPanel: pane.toggleRightPanel,
    onToggleMaximizeRegion: (region) => {
      const target = resolveMaximizeTarget(
        region,
        layout.prefs.terminalOpen,
        layout.prefs.rightPanelOpen,
      );
      if (target) pane.toggleMaximizeRegion(target);
    },
    onCloseActiveEditorTab: () => {
      if (isInspectorTabActive(layout.prefs, "files") && codeEditor.activeTab) {
        setCloseActiveEditorTabSeq((seq) => seq + 1);
      }
    },
    onClearDesignSelection: previewSession.clearSelection,
    onCycleTheme: theme.cycleTheme,
    onStartRenameFocused: () =>
      prefs.startRename(prefs.focusedAgentId, pane.effectiveSidebarOpen ? "sidebar" : "terminal"),
    onCloseContextMenu: () => setContextMenuOpen(false),
    onCancelRename: prefs.cancelRename,
    onCloseModals: () => {
      prefs.setTaskFormMode(null);
      prefs.setPickerOpen(false);
    },
  });
  return { hasSecurityModal, closeActiveEditorTabSeq, setContextMenuOpen };
}
