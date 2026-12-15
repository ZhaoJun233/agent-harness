import { useState } from "react";
import type { AgentOsProcess } from "../types/agentOs";
import { ChevronIcon } from "./Icons";
import { isLiveProcessState, ProcessTreeRow } from "./ProcessTreeRow";
import { StatusDot } from "./StatusDot";

export interface ProcessTreePillProps {
  readonly processes: readonly AgentOsProcess[];
  readonly busyProcessIds: ReadonlySet<string>;
  readonly onPause: (procId: string) => Promise<unknown>;
  readonly onResume: (procId: string) => Promise<unknown>;
  readonly onMessage: (procId: string, content: string) => Promise<unknown>;
  readonly onCancel: (procId: string) => Promise<unknown>;
  readonly onAttachCli: (procId: string) => void;
  readonly onInspectProcess: (procId: string) => void;
}

export function ProcessTreePill(props: ProcessTreePillProps) {
  const [expanded, setExpanded] = useState(false);
  if (props.processes.length === 0) return null;

  const doneCount = props.processes.filter(
    (p) => p.state === "COMPLETED" || p.state === "REAPED",
  ).length;
  const liveCount = props.processes.filter((p) => isLiveProcessState(p.state)).length;
  const waitingCount = props.processes.filter(
    (p) => p.state === "WAITING_INPUT" || p.state === "WAITING_APPROVAL",
  ).length;

  return (
    <div
      data-process-tree-pill="true"
      className="mb-2 rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-card)]/90 text-xs"
    >
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((v) => !v)}
        className="ui-transition flex w-full items-center justify-between gap-2 px-3 py-1.5 text-left hover:bg-[var(--bg-elevated)]/50"
      >
        <span className="flex items-center gap-2 text-2xs font-medium text-[var(--text-secondary)]">
          <StatusDot
            tone={waitingCount > 0 ? "warning" : liveCount > 0 ? "running" : "completed"}
            pulse={liveCount > 0}
            sizeClass="h-1.5 w-1.5"
          />
          <span>任务 / 进程树</span>
          {waitingCount > 0 && (
            <span className="rounded-full bg-amber-500/15 px-1.5 py-0 text-3xs text-[var(--state-warning)]">
              {waitingCount} 项待处理
            </span>
          )}
        </span>
        <span className="flex items-center gap-1 font-mono text-2xs text-[var(--text-muted)] tabular-nums">
          <span>
            {doneCount}/{props.processes.length}
          </span>
          <ChevronIcon className={`h-3 w-3 transition-transform ${expanded ? "rotate-90" : ""}`} />
        </span>
      </button>

      {expanded && (
        <ul className="max-h-52 space-y-0.5 overflow-y-auto border-t border-[var(--border-hairline)] p-1.5">
          {props.processes.map((proc) => (
            <ProcessTreeRow
              key={proc.process_id}
              proc={proc}
              busy={props.busyProcessIds.has(proc.process_id)}
              onPause={props.onPause}
              onResume={props.onResume}
              onMessage={props.onMessage}
              onCancel={props.onCancel}
              onAttachCli={props.onAttachCli}
              onInspectProcess={props.onInspectProcess}
            />
          ))}
        </ul>
      )}
    </div>
  );
}
