import { useEffect, useMemo, useRef, useState } from "react";
import { ApprovalModal } from "./components/ApprovalModal";
import { CloseConfirmModal } from "./components/CloseConfirmModal";
import { DiffDrawer } from "./components/DiffDrawer";
import { StartupGuard } from "./components/StartupGuard";
import { TaskBoard } from "./components/TaskBoard";
import { TaskFormModal, type TaskFormMode } from "./components/TaskFormModal";
import { TerminalPane } from "./components/TerminalPane";
import { Toolbar } from "./components/Toolbar";
import { WorkspacePickerModal } from "./components/WorkspacePickerModal";
import { useHarnessActions } from "./hooks/useHarnessActions";
import { useHarnessState } from "./hooks/useHarnessState";
import {
  buildVisibleSlots,
  computeMinPaneCount,
  type InspectorRef,
  resolveInspectorTarget,
  SLOT_IDS,
} from "./hooks/useWorkbenchLayout";
import type { CliPresetId } from "./types/protocol";

export function App() {
  const state = useHarnessState();
  const actions = useHarnessActions({
    onError: state.reportError,
    onAfterRefresh: state.refreshAll,
    onWorkspaceSwitched: state.applySwitchedWorkspace,
  });

  const [selectedPreset, setSelectedPreset] = useState<CliPresetId>("shell");
  const userPickedPresetRef = useRef(false);
  const [customCmd, setCustomCmd] = useState("");
  const [paneCount, setPaneCount] = useState(2);
  const [autoFix, setAutoFix] = useState(true);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [taskFormMode, setTaskFormMode] = useState<TaskFormMode | null>(null);
  const [inspectorRef, setInspectorRef] = useState<InspectorRef | null>(null);

  useEffect(() => {
    if (userPickedPresetRef.current || state.presets.length === 0) return;
    const preferred = state.presets.find(
      (item) =>
        item.available &&
        (item.preset_id === "claude" || item.preset_id === "codex" || item.preset_id === "gemini"),
    );
    if (preferred) setSelectedPreset(preferred.preset_id);
  }, [state.presets]);

  const prevRepoRef = useRef<string | null>(null);
  const currentRepo = state.workspace?.repo_root ?? null;
  useEffect(() => {
    if (prevRepoRef.current !== null && prevRepoRef.current !== currentRepo) {
      setInspectorRef(null);
      setTaskFormMode(null);
    }
    prevRepoRef.current = currentRepo;
  }, [currentRepo]);

  const minPaneCount = useMemo(() => computeMinPaneCount(state.agents), [state.agents]);
  const effectivePaneCount = Math.max(paneCount, minPaneCount);
  const visibleSlots = useMemo(
    () => buildVisibleSlots(state.agents, effectivePaneCount, selectedPreset),
    [effectivePaneCount, selectedPreset, state.agents],
  );
  const diffTarget = useMemo(
    () => resolveInspectorTarget(inspectorRef, state.tasks, state.agents),
    [inspectorRef, state.agents, state.tasks],
  );

  const selectedPresetInfo = state.presets.find((item) => item.preset_id === selectedPreset);
  const selectedPresetAvailable = selectedPresetInfo?.available ?? selectedPreset === "custom";
  const effectiveAutoFix = state.orchestratorRunning ? state.autoFixEnabled : autoFix;

  if (state.bootPhase !== "ready") {
    return (
      <>
        <StartupGuard
          phase={state.bootPhase}
          attempt={state.bootAttempt}
          message={state.bootMessage}
          apiBaseUrl={state.apiBaseUrl}
          onRetry={state.retryBootstrap}
          onExit={() => void state.closeGuard.exitApp()}
        />
        <CloseConfirmModal
          open={state.closeGuard.closeConfirmOpen}
          busy={state.closeGuard.forceClosing}
          onCancel={state.closeGuard.cancelClose}
          onConfirmForceClose={state.closeGuard.confirmForceClose}
        />
      </>
    );
  }

  const gridClass = visibleSlots.length === 1 ? "grid-cols-1" : "grid-cols-2 auto-rows-fr";
  const canStartManual =
    !state.orchestratorRunning &&
    selectedPresetAvailable &&
    (selectedPreset !== "custom" || customCmd.trim().length > 0);
  const approvalBusy = Array.from(actions.busyKeys).some((key) => key.startsWith("approval-"));

  return (
    <div className="flex h-screen w-screen flex-col overflow-hidden bg-slate-950 text-slate-100">
      <Toolbar
        workspace={state.workspace}
        presets={state.presets}
        selectedPreset={selectedPreset}
        selectedPresetAvailable={selectedPresetAvailable}
        customCmd={customCmd}
        paneCount={effectivePaneCount}
        minPaneCount={minPaneCount}
        autoFix={effectiveAutoFix}
        orchestratorRunning={state.orchestratorRunning}
        hasActiveWork={state.hasActiveWork}
        wsStatus={state.wsStatus}
        hasAnyBusy={actions.hasAnyBusy}
        stoppingOrchestrator={actions.isBusy("orchestrator-stop")}
        onSelectPreset={(id) => {
          userPickedPresetRef.current = true;
          setSelectedPreset(id);
        }}
        onCustomCmdChange={setCustomCmd}
        onPaneCountChange={(next) => setPaneCount(Math.max(next, minPaneCount))}
        onAutoFixChange={setAutoFix}
        onSwitchWorkspace={(root) => void actions.switchWorkspace(root)}
        onOpenPicker={() => setPickerOpen(true)}
        onOpenNewTask={() => setTaskFormMode({ kind: "create" })}
        onStartAll={() =>
          void actions.startOrchestrator(
            SLOT_IDS.slice(0, effectivePaneCount),
            selectedPreset,
            customCmd,
            effectiveAutoFix,
          )
        }
        onStopAll={() => void actions.stopOrchestrator()}
      />

      {state.bannerError && (
        <div className="fixed top-3 left-1/2 z-[60] flex max-w-2xl -translate-x-1/2 items-center gap-3 rounded-xl border border-rose-500/40 bg-rose-950/95 px-4 py-2 text-xs text-rose-100 shadow-2xl">
          <span>{state.bannerError}</span>
          <button
            type="button"
            onClick={state.dismissError}
            className="shrink-0 rounded px-2 py-0.5 text-rose-300 hover:bg-rose-900/60"
          >
            忽略
          </button>
        </div>
      )}

      <main className="flex min-h-0 flex-1 overflow-hidden">
        <TaskBoard
          tasks={state.tasks}
          busyKeys={actions.busyKeys}
          onNewTask={() => setTaskFormMode({ kind: "create" })}
          onDeleteTask={(id) => void actions.deleteTask(id)}
          onRetryTask={(task) => setTaskFormMode({ kind: "retry", task })}
          onInspectTask={(task) => setInspectorRef({ kind: "task", taskId: task.task_id })}
        />

        <div className={`grid min-h-0 flex-1 gap-2.5 p-2.5 ${gridClass}`}>
          {visibleSlots.map((slot) => (
            <TerminalPane
              key={`${currentRepo ?? "none"}:${slot.agent_id}`}
              slot={slot}
              busy={
                actions.isBusy(`start-${slot.agent_id}`) || actions.isBusy(`kill-${slot.agent_id}`)
              }
              canStart={canStartManual}
              onStartManual={(id) =>
                void actions.startManualAgent(
                  id,
                  selectedPreset,
                  customCmd,
                  Boolean(state.workspace?.is_git_repo),
                )
              }
              onKill={(id) => void actions.killAgent(id)}
              onInspect={(targetSlot) =>
                setInspectorRef({ kind: "agent", agentId: targetSlot.agent_id })
              }
            />
          ))}
        </div>
      </main>

      <WorkspacePickerModal
        open={pickerOpen}
        initialPath={state.workspace?.repo_root}
        switching={actions.isBusy("switch-workspace")}
        onBrowse={actions.browseDirectory}
        onSelect={async (root) => {
          const updated = await actions.switchWorkspace(root);
          if (updated) setPickerOpen(false);
        }}
        onClose={() => setPickerOpen(false)}
      />

      <TaskFormModal
        mode={taskFormMode}
        existingTasks={state.tasks}
        submitting={
          actions.isBusy("create-task") ||
          Array.from(actions.busyKeys).some((k) => k.startsWith("retry-"))
        }
        onSubmitCreate={async (payload) => {
          const created = await actions.createTask(payload);
          if (created) setTaskFormMode(null);
        }}
        onSubmitRetry={async (taskId, payload) => {
          const retried = await actions.retryTask(taskId, payload);
          if (retried) setTaskFormMode(null);
        }}
        onClose={() => setTaskFormMode(null)}
      />

      <DiffDrawer
        target={diffTarget}
        onClose={() => setInspectorRef(null)}
        onMutated={state.refreshAll}
      />

      <ApprovalModal
        queue={state.approvals}
        busy={approvalBusy}
        onResolve={async (id, approved, allowSimilar) => {
          await actions.resolveApproval(id, approved, allowSimilar);
        }}
      />

      <CloseConfirmModal
        open={state.closeGuard.closeConfirmOpen}
        busy={state.closeGuard.forceClosing}
        onCancel={state.closeGuard.cancelClose}
        onConfirmForceClose={state.closeGuard.confirmForceClose}
      />
    </div>
  );
}

export default App;
