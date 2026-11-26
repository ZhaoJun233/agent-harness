import { useMemo, useState } from "react";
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
import type { DiffDrawerTarget } from "./hooks/useWorktreeDiff";
import type { AgentSlotState, CliPresetId, TaskSpec } from "./types/protocol";

const SLOT_IDS = ["agent-1", "agent-2", "agent-3", "agent-4"] as const;

function buildVisibleSlots(
  agents: readonly AgentSlotState[],
  paneCount: number,
  defaultPreset: CliPresetId,
): readonly AgentSlotState[] {
  const byId = new Map<string, AgentSlotState>(agents.map((item) => [item.agent_id, item]));
  return SLOT_IDS.slice(0, paneCount).map(
    (id) =>
      byId.get(id) ?? {
        agent_id: id,
        status: "IDLE",
        pid: null,
        current_task_id: null,
        preset_id: defaultPreset,
        worktree_id: null,
        worktree_path: null,
        last_error: null,
      },
  );
}

export function App() {
  const state = useHarnessState();
  const actions = useHarnessActions({
    onError: state.reportError,
    onAfterRefresh: state.refreshAll,
  });

  const [selectedPreset, setSelectedPreset] = useState<CliPresetId>("shell");
  const [customCmd, setCustomCmd] = useState("");
  const [paneCount, setPaneCount] = useState(2);
  const [autoFix, setAutoFix] = useState(true);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [taskFormMode, setTaskFormMode] = useState<TaskFormMode | null>(null);
  const [diffTarget, setDiffTarget] = useState<DiffDrawerTarget | null>(null);

  const visibleSlots = useMemo(
    () => buildVisibleSlots(state.agents, paneCount, selectedPreset),
    [paneCount, selectedPreset, state.agents],
  );

  if (state.bootPhase !== "ready") {
    return (
      <StartupGuard
        phase={state.bootPhase}
        attempt={state.bootAttempt}
        message={state.bootMessage}
        onRetry={state.retryBootstrap}
      />
    );
  }

  const gridClass = paneCount === 1 ? "grid-cols-1" : "grid-cols-2";

  const openTaskInspector = (task: TaskSpec): void => {
    setDiffTarget({
      worktreeId: task.worktree_id,
      taskId: task.task_id,
      title: `任务审查 · ${task.title}`,
    });
  };

  const openAgentInspector = (slot: AgentSlotState): void => {
    setDiffTarget({
      worktreeId: slot.worktree_id,
      taskId: slot.current_task_id,
      title: `工位审查 · ${slot.agent_id}`,
    });
  };

  return (
    <div className="flex h-screen w-screen flex-col overflow-hidden bg-slate-950 text-slate-100">
      <Toolbar
        workspace={state.workspace}
        presets={state.presets}
        selectedPreset={selectedPreset}
        customCmd={customCmd}
        paneCount={paneCount}
        autoFix={autoFix}
        orchestratorRunning={state.orchestratorRunning}
        hasActiveWork={state.hasActiveWork}
        wsStatus={state.wsStatus}
        busyKey={actions.busyKey}
        onSelectPreset={setSelectedPreset}
        onCustomCmdChange={setCustomCmd}
        onPaneCountChange={setPaneCount}
        onAutoFixChange={setAutoFix}
        onSwitchWorkspace={(root) => void actions.switchWorkspace(root)}
        onOpenPicker={() => setPickerOpen(true)}
        onOpenNewTask={() => setTaskFormMode({ kind: "create" })}
        onStartAll={() =>
          void actions.startOrchestrator(
            SLOT_IDS.slice(0, paneCount),
            selectedPreset,
            customCmd,
            autoFix,
          )
        }
        onStopAll={() => void actions.stopOrchestrator()}
      />

      {state.bannerError && (
        <div className="flex items-center justify-between border-b border-rose-500/30 bg-rose-950/50 px-4 py-2 text-xs text-rose-200">
          <span>{state.bannerError}</span>
          <button
            type="button"
            onClick={state.dismissError}
            className="rounded px-2 py-0.5 text-rose-300 hover:bg-rose-900/60"
          >
            忽略
          </button>
        </div>
      )}

      <main className="flex min-h-0 flex-1 overflow-hidden">
        <TaskBoard
          tasks={state.tasks}
          busyKey={actions.busyKey}
          onNewTask={() => setTaskFormMode({ kind: "create" })}
          onDeleteTask={(id) => void actions.deleteTask(id)}
          onRetryTask={(task) => setTaskFormMode({ kind: "retry", task })}
          onInspectTask={openTaskInspector}
        />

        <div className={`grid min-h-0 flex-1 gap-2.5 p-2.5 ${gridClass}`}>
          {visibleSlots.map((slot) => (
            <TerminalPane
              key={slot.agent_id}
              slot={slot}
              busy={
                actions.busyKey === `start-${slot.agent_id}` ||
                actions.busyKey === `kill-${slot.agent_id}`
              }
              canStart={selectedPreset !== "custom" || customCmd.trim().length > 0}
              onStartManual={(id) => void actions.startManualAgent(id, selectedPreset, customCmd)}
              onKill={(id) => void actions.killAgent(id)}
              onInspect={openAgentInspector}
            />
          ))}
        </div>
      </main>

      <WorkspacePickerModal
        open={pickerOpen}
        initialPath={state.workspace?.repo_root}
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
        submitting={actions.busyKey !== null}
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
        onClose={() => setDiffTarget(null)}
        onMutated={state.refreshAll}
      />

      <ApprovalModal
        queue={state.approvals}
        busy={actions.busyKey?.startsWith("approval-") ?? false}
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
