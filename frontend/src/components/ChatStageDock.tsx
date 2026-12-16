import { ApprovalDockBar } from "./ApprovalDockBar";
import { ProcessTreePill } from "./ProcessTreePill";
import type { WorkbenchStageProps } from "./WorkbenchStage";

export function ChatStageDock(
  props: Pick<WorkbenchStageProps, "state" | "actions" | "ctrl" | "onInspectProcess"> & {
    readonly onOpenCli: (procId?: string) => void;
  },
) {
  const { state, actions, ctrl, onOpenCli } = props;
  const { pane, processTree } = ctrl;
  if (!processTree) return null;
  return (
    <>
      <ProcessTreePill
        processes={processTree.processes}
        busyProcessIds={processTree.busyProcessIds}
        onPause={processTree.pauseProcess}
        onResume={processTree.resumeProcess}
        onMessage={processTree.messageProcess}
        onCancel={processTree.cancelProcess}
        onAttachCli={onOpenCli}
        onInspectProcess={(procId) => {
          props.onInspectProcess?.(procId);
          pane.openInspectorSurface("log");
        }}
      />
      <ApprovalDockBar
        approvals={state.approvals}
        asks={processTree.asks}
        busy={actions.hasActiveWorkspaceBusy}
        onResolveApproval={(id, approved, allowSimilar) =>
          actions.resolveApproval(id, approved, allowSimilar)
        }
        onReplyAsk={processTree.replyAsk}
        onViewInCli={onOpenCli}
      />
    </>
  );
}
