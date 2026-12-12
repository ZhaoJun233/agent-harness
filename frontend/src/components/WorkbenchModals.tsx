import type { useHarnessActions } from "../hooks/useHarnessActions";
import type { HarnessStateResult } from "../hooks/useHarnessState";
import type { WorkbenchSessionPrefs } from "../hooks/useWorkbenchSessionPrefs";
import { ApprovalModal } from "./ApprovalModal";
import { CloseConfirmModal } from "./CloseConfirmModal";
import { TaskFormModal } from "./TaskFormModal";
import { WorkspacePickerModal } from "./WorkspacePickerModal";

export interface WorkbenchModalsProps {
  readonly state: HarnessStateResult;
  readonly actions: ReturnType<typeof useHarnessActions>;
  readonly prefs: WorkbenchSessionPrefs;
  readonly aliases: Readonly<Record<string, string>>;
  readonly approvalSlotVisible: boolean;
  readonly onShowApproval?: () => void;
}

export function WorkbenchModals({
  state,
  actions,
  prefs,
  aliases,
  approvalSlotVisible,
  onShowApproval,
}: WorkbenchModalsProps) {
  const approvalPaneReady =
    approvalSlotVisible &&
    prefs.focusedAgentId === state.approvals[0]?.agent_id &&
    (!prefs.expandedAgentId || prefs.expandedAgentId === prefs.focusedAgentId);
  const activeWsPrefix = state.activeWorkspaceId ? `${state.activeWorkspaceId}:` : "";
  const approvalBusy =
    activeWsPrefix.length > 0 &&
    Array.from(actions.busyKeys).some((key) => key.startsWith(`${activeWsPrefix}approval-`));
  const taskSubmitting =
    actions.isScopedBusy("create-task") ||
    (activeWsPrefix.length > 0 &&
      Array.from(actions.busyKeys).some((k) => k.startsWith(`${activeWsPrefix}retry-`)));

  return (
    <>
      {state.bannerError && (
        <div className="fixed top-3 left-1/2 z-[60] flex max-w-2xl -translate-x-1/2 items-center gap-3 rounded-xl border border-rose-500/40 bg-[var(--cta-danger-bg)] px-4 py-2 text-xs text-[var(--state-danger)] shadow-2xl">
          <span>{state.bannerError}</span>
          <button
            type="button"
            onClick={state.dismissError}
            className="shrink-0 rounded px-2 py-0.5 hover:bg-rose-500/15"
          >
            忽略
          </button>
        </div>
      )}

      <WorkspacePickerModal
        open={prefs.pickerOpen}
        initialPath={state.workspace?.repo_root}
        switching={actions.isBusy("open-workspace")}
        onBrowse={actions.browseDirectory}
        onSelect={async (root) => {
          const updated = await actions.openWorkspace(root);
          if (updated) prefs.setPickerOpen(false);
        }}
        onClose={() => prefs.setPickerOpen(false)}
      />

      <TaskFormModal
        mode={prefs.taskFormMode}
        existingTasks={state.tasks}
        submitting={taskSubmitting}
        onSubmitCreate={async (payload) => {
          const mode = prefs.taskFormMode;
          const created = await actions.createTask({
            ...payload,
            design_assets: mode?.kind === "create" ? mode.designAssets : undefined,
          });
          if (created) prefs.setTaskFormMode(null);
        }}
        onSubmitRetry={async (taskId, payload) => {
          const retried = await actions.retryTask(taskId, payload);
          if (retried) prefs.setTaskFormMode(null);
        }}
        onClose={() => prefs.setTaskFormMode(null)}
      />

      <ApprovalModal
        queue={state.approvals}
        busy={approvalBusy || !approvalPaneReady}
        needsContext={!approvalPaneReady}
        onShowContext={onShowApproval}
        agentAliases={aliases}
        onResolve={async (id, approved, allowSimilar) => {
          await actions.resolveApproval(id, approved, allowSimilar);
        }}
      />

      <CloseConfirmModal
        open={state.closeGuard.closeConfirmOpen}
        busy={state.closeGuard.forceClosing}
        activeWorkspaces={state.closeGuard.activeWorkspaces}
        dirtyTabCount={state.closeGuard.dirtyTabCount}
        onCancel={state.closeGuard.cancelClose}
        onCloseWindowOnly={state.closeGuard.confirmCloseWindowOnly}
        onConfirmForceClose={state.closeGuard.confirmForceClose}
      />
    </>
  );
}
