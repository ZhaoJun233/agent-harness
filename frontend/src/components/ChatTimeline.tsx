import type { ReactNode } from "react";
import { useTimelineScrollAnchor } from "../hooks/useTimelineScrollAnchor";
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
import { ChatComposer } from "./ChatComposer";
import {
  EmptyOnboardingState,
  GoalHeaderStrip,
  HistoryPaginationBar,
  JumpToLatestBar,
  ResumeGoalBanner,
} from "./ChatTimelineChrome";
import { ChatTurnItem } from "./ChatTurnItem";
import { VerdictViewCard } from "./ChatVerdictCard";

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
  readonly hasMoreHistory?: boolean;
  readonly hasNewerGap?: boolean;
  readonly missedLiveCount?: number;
  readonly loadingHistory?: boolean;
  readonly historyError?: string | null;
  readonly prependCount?: number;
  readonly jumpToLatestCount?: number;
  readonly submitting: boolean;
  readonly error: string | null;
  readonly onLoadOlderHistory?: () => Promise<unknown>;
  readonly onJumpToLatest?: () => void;
  readonly onRetryHistory?: () => void;
  readonly onResumeGoal?: (goalId?: string) => Promise<unknown>;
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

function ChatTimelineFooter(props: ChatTimelineProps) {
  const { activeGoal } = props;
  const canResumeFailed = Boolean(
    activeGoal?.state === "FAILED" && activeGoal.can_resume && props.onResumeGoal,
  );
  return (
    <div className="shrink-0 px-5 pb-4 pt-1">
      <div className="mx-auto w-full max-w-[736px]">
        {props.hasNewerGap && props.onJumpToLatest && (
          <JumpToLatestBar
            missedLiveCount={props.missedLiveCount}
            loading={props.loadingHistory}
            onJumpToLatest={props.onJumpToLatest}
          />
        )}
        {canResumeFailed && activeGoal && (
          <ResumeGoalBanner
            goal={activeGoal}
            submitting={props.submitting}
            onResume={() => void props.onResumeGoal?.(activeGoal.goal_id)}
          />
        )}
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
            presets={props.presets}
            skills={props.skills ?? []}
            activeGoal={activeGoal}
            processes={props.processes}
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
  );
}

export function ChatTimeline(props: ChatTimelineProps) {
  const {
    activeGoal,
    transcript,
    verdicts,
    processes,
    prependCount = 0,
    hasNewerGap = false,
    jumpToLatestCount = 0,
  } = props;
  const rootProcess = processes.find((p) => p.kind === "root");
  const windowTailSeq = transcript.at(-1)?.seq ?? 0;
  const { scrollRef, bottomRef, captureScrollHeight } = useTimelineScrollAnchor({
    goalId: activeGoal?.goal_id ?? null,
    windowTailSeq,
    itemCount: transcript.length + verdicts.length,
    verdictsLen: verdicts.length,
    prependCount,
    hasNewerGap,
    loadingHistory: Boolean(props.loadingHistory),
    jumpToLatestCount,
  });

  const standaloneVerdicts = transcript.some((ev) => ev.kind === "verdict") ? [] : verdicts;
  const isEmpty = !activeGoal && transcript.length === 0;
  const handleLoadOlder = props.onLoadOlderHistory
    ? () => {
        captureScrollHeight();
        void props.onLoadOlderHistory?.();
      }
    : undefined;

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

      <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto px-5 py-6">
        <div className="mx-auto w-full max-w-[736px]">
          {activeGoal && (
            <HistoryPaginationBar
              hasMoreHistory={props.hasMoreHistory}
              loadingHistory={props.loadingHistory}
              historyError={props.historyError}
              onLoadOlder={handleLoadOlder}
              onRetryHistory={props.onRetryHistory}
            />
          )}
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

      <ChatTimelineFooter {...props} />
    </section>
  );
}
