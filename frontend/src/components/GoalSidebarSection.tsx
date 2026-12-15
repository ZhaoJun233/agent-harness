import type { AgentOsGoal, GoalState } from "../types/agentOs";
import type { StatusTone } from "../types/statusMeta";
import { AgentBrandIcon } from "./AgentBrandIcon";
import { PlusIcon } from "./Icons";
import { StatusDot } from "./StatusDot";

export interface GoalSidebarSectionProps {
  readonly goals: readonly AgentOsGoal[];
  readonly activeGoalId: string | null;
  readonly goalPresetsByGoalId?: Readonly<Record<string, string>>;
  readonly filterQuery: string;
  readonly onSelectGoal: (goalId: string) => void;
  readonly onNewGoal: () => void;
}

const GOAL_STATE_TONE: Record<GoalState, { readonly tone: StatusTone; readonly pulse: boolean }> = {
  ACTIVE: { tone: "running", pulse: true },
  WAITING_APPROVAL: { tone: "warning", pulse: true },
  WAITING_INPUT: { tone: "warning", pulse: true },
  REVIEWING: { tone: "verifying", pulse: true },
  COMPLETED: { tone: "completed", pulse: false },
  FAILED: { tone: "danger", pulse: false },
  CANCELLED: { tone: "idle", pulse: false },
};

export function GoalSidebarSection(props: GoalSidebarSectionProps) {
  const query = props.filterQuery.trim().toLowerCase();
  const visible = query
    ? props.goals.filter(
        (g) =>
          g.title.toLowerCase().includes(query) ||
          (g.model_name?.toLowerCase().includes(query) ?? false),
      )
    : props.goals;

  return (
    <section
      data-goal-sidebar-section="true"
      className="border-b border-[var(--border-hairline)] px-2.5 py-2"
    >
      <div className="mb-1.5 flex items-center justify-between gap-2 px-1">
        <span className="text-2xs font-medium tracking-wide text-[var(--text-muted)]">
          会话 ({props.goals.length})
        </span>
        <button
          type="button"
          onClick={props.onNewGoal}
          className="ui-transition inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-2xs font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
        >
          <PlusIcon className="h-3 w-3" />
          新对话
        </button>
      </div>

      {visible.length === 0 ? (
        <p className="px-2 py-1 text-2xs text-[var(--text-muted)]">
          {props.goals.length === 0 ? "暂无会话，点击「新对话」发起目标" : "无匹配会话"}
        </p>
      ) : (
        <ul className="space-y-0.5">
          {visible.map((goal) => {
            const active = goal.goal_id === props.activeGoalId;
            const meta = GOAL_STATE_TONE[goal.state];
            const presetId = props.goalPresetsByGoalId?.[goal.goal_id];
            return (
              <li key={goal.goal_id}>
                <button
                  type="button"
                  data-goal-item={goal.goal_id}
                  aria-current={active ? "true" : undefined}
                  onClick={() => props.onSelectGoal(goal.goal_id)}
                  className={`ui-transition flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left ${
                    active
                      ? "bg-[var(--bg-elevated)] text-[var(--text-primary)]"
                      : "text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)]/60 hover:text-[var(--text-primary)]"
                  }`}
                >
                  <AgentBrandIcon presetId={presetId} modelName={goal.model_name} size={14} />
                  <span className="min-w-0 flex-1 truncate text-xs font-medium">{goal.title}</span>
                  {goal.generation > 1 && (
                    <span className="shrink-0 font-mono text-3xs text-[var(--text-muted)]">
                      G{goal.generation}
                    </span>
                  )}
                  <StatusDot
                    tone={meta.tone}
                    pulse={meta.pulse}
                    sizeClass="h-1.5 w-1.5"
                    label={goal.state}
                  />
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
