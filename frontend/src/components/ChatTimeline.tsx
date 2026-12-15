import { type ReactNode, useEffect, useRef } from "react";
import type {
  AgentOsGoal,
  AgentOsPreset,
  AgentOsProcess,
  PermissionMode,
  ReviewVerdict,
  SkillSummary,
  TranscriptEvent,
} from "../types/agentOs";
import type { CreateGoalPayload, ProcessUsage } from "../types/agentOsPayloads";
import { AgentBrandIcon } from "./AgentBrandIcon";
import { ChatComposer } from "./ChatComposer";
import { ChatTurnItem } from "./ChatTurnItem";
import { VerdictViewCard } from "./ChatVerdictCard";
import { formatReasoningEffort } from "./ComposerModelControls";
import { LockbayIcon } from "./LockbayIcon";

export interface ChatTimelineProps {
  readonly workspaceName: string | null;
  readonly branch: string | null;
  readonly resolvedTheme: "dark" | "light";
  readonly presets: readonly AgentOsPreset[];
  readonly skills?: readonly SkillSummary[];
  readonly activeGoal: AgentOsGoal | null;
  readonly processes: readonly AgentOsProcess[];
  readonly rootUsage?: ProcessUsage | null;
  readonly transcript: readonly TranscriptEvent[];
  readonly verdicts: readonly ReviewVerdict[];
  readonly submitting: boolean;
  readonly error: string | null;
  readonly onCreateGoal: (payload: CreateGoalPayload) => Promise<unknown>;
  readonly onSendMessage: (content: string) => Promise<unknown>;
  readonly onUpdatePermission?: (mode: PermissionMode, effort?: string | null) => Promise<unknown>;
  readonly onOpenCli?: (procId?: string) => void;
  readonly onCancelGoal?: () => Promise<unknown>;
  readonly onOpenInspector?: () => void;
  readonly onDismissError?: () => void;
  readonly dockSlot?: ReactNode;
  readonly composerSlot?: ReactNode;
}

function EmptyOnboardingState(props: {
  readonly resolvedTheme: "dark" | "light";
  readonly workspaceName: string | null;
}) {
  return (
    <div
      data-chat-empty-state="true"
      className="flex flex-col items-center justify-center py-20 text-center"
    >
      <LockbayIcon size={44} resolvedTheme={props.resolvedTheme} />
      <h1 className="mt-4 text-base font-medium text-[var(--text-primary)]">
        {props.workspaceName ? "描述目标，开始一次多进程会话" : "请先打开一个本地工作区"}
      </h1>
      <p className="mt-1.5 max-w-md text-xs leading-relaxed text-[var(--text-muted)]">
        Root 进程将在隔离工作树中自动规划、并行派生只读 Probe / 读写 Worker 与独立 Reviewer。
      </p>
    </div>
  );
}

function GoalHeaderStrip(props: {
  readonly goal: AgentOsGoal;
  readonly rootPresetId?: string;
  readonly processCount: number;
  readonly onCancelGoal?: () => Promise<unknown>;
  readonly onOpenInspector?: () => void;
}) {
  const { goal, rootPresetId, processCount } = props;
  const active = goal.state === "ACTIVE" || goal.state === "REVIEWING";
  return (
    <div
      data-chat-goal-header="true"
      className="flex shrink-0 items-center justify-between gap-3 border-b border-[var(--border-hairline)] px-5 py-2"
    >
      <div className="flex min-w-0 items-center gap-2">
        <AgentBrandIcon presetId={rootPresetId} modelName={goal.model_name} size={15} />
        <h2 className="truncate text-xs font-semibold text-[var(--text-primary)]">{goal.title}</h2>
        <span className="shrink-0 rounded-full bg-[var(--bg-elevated)] px-2 py-0.5 font-mono text-3xs text-[var(--text-secondary)]">
          {goal.state}
        </span>
        {goal.model_name && (
          <span className="hidden shrink-0 text-3xs text-[var(--text-muted)] sm:inline">
            {goal.model_name} · {formatReasoningEffort(goal.reasoning_effort)}
          </span>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-2">
        {processCount > 0 && (
          <span className="font-mono text-3xs text-[var(--text-muted)] tabular-nums">
            进程 {processCount}
          </span>
        )}
        {props.onOpenInspector && (
          <button
            type="button"
            onClick={props.onOpenInspector}
            className="ui-transition rounded-md px-2 py-0.5 text-2xs text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
          >
            检视 ↗
          </button>
        )}
        {active && props.onCancelGoal && (
          <button
            type="button"
            onClick={() => void props.onCancelGoal?.()}
            className="ui-transition rounded-md px-2 py-0.5 text-2xs text-[var(--state-danger)] hover:bg-[var(--cta-danger-bg)]"
          >
            停止
          </button>
        )}
      </div>
    </div>
  );
}

export function ChatTimeline(props: ChatTimelineProps) {
  const { activeGoal, presets, transcript, verdicts, processes } = props;
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const rootProcess = processes.find((p) => p.kind === "root");
  const totalItems = transcript.length + verdicts.length;

  useEffect(() => {
    if (totalItems > 0) bottomRef.current?.scrollIntoView({ block: "end" });
  }, [totalItems]);

  const hasTranscriptVerdicts = transcript.some((ev) => ev.kind === "verdict");
  const standaloneVerdicts = hasTranscriptVerdicts ? [] : verdicts;
  const isEmpty = !activeGoal && transcript.length === 0;

  return (
    <section
      data-chat-timeline="true"
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-[var(--bg-canvas)]"
    >
      {activeGoal && (
        <GoalHeaderStrip
          goal={activeGoal}
          rootPresetId={rootProcess?.preset_id}
          processCount={processes.length}
          onCancelGoal={props.onCancelGoal}
          onOpenInspector={props.onOpenInspector}
        />
      )}

      <div className="min-h-0 flex-1 overflow-y-auto px-5 py-6">
        <div className="mx-auto w-full max-w-[736px]">
          {isEmpty ? (
            <EmptyOnboardingState
              resolvedTheme={props.resolvedTheme}
              workspaceName={props.workspaceName}
            />
          ) : (
            <div className="space-y-1">
              {transcript.map((ev) => (
                <ChatTurnItem
                  key={`${ev.goal_id}:${ev.seq}`}
                  event={ev}
                  onInspectDiff={props.onOpenInspector}
                />
              ))}
              {standaloneVerdicts.map((v) => (
                <VerdictViewCard key={v.verdict_id} verdict={v} />
              ))}
            </div>
          )}
          <div ref={bottomRef} />
        </div>
      </div>

      <div className="shrink-0 px-5 pb-4 pt-1">
        <div className="mx-auto w-full max-w-[736px]">
          {props.error && (
            <div className="mb-2 flex items-center justify-between rounded-xl border border-rose-500/35 bg-[var(--cta-danger-bg)] px-3 py-1.5 text-2xs text-[var(--state-danger)]">
              <span className="truncate">{props.error}</span>
              {props.onDismissError && (
                <button type="button" onClick={props.onDismissError} className="ml-2 shrink-0">
                  ×
                </button>
              )}
            </div>
          )}

          {props.dockSlot}

          {props.composerSlot ?? (
            <ChatComposer
              workspaceName={props.workspaceName}
              branch={props.branch}
              presets={presets}
              skills={props.skills ?? []}
              activeGoal={activeGoal}
              processes={processes}
              rootUsage={props.rootUsage ?? null}
              submitting={props.submitting}
              onCreateGoal={props.onCreateGoal}
              onSendMessage={props.onSendMessage}
              onUpdatePermission={props.onUpdatePermission ?? (async () => null)}
              onOpenCli={props.onOpenCli ?? (() => {})}
            />
          )}
        </div>
      </div>
    </section>
  );
}
