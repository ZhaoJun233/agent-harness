import { useCallback, useEffect, useState } from "react";
import { ApiError } from "../services/apiErrors";
import type { AgentOsGoal } from "../types/agentOs";

export interface GoalSelection {
  readonly goals: readonly AgentOsGoal[];
  readonly activeGoalId: string | null;
}

export const EMPTY_GOAL_SELECTION: GoalSelection = { goals: [], activeGoalId: null };

export function sortGoals(list: readonly AgentOsGoal[]): readonly AgentOsGoal[] {
  return [...list].sort((a, b) => b.updated_at.localeCompare(a.updated_at));
}

export function upsertGoal(
  list: readonly AgentOsGoal[],
  next: AgentOsGoal,
): readonly AgentOsGoal[] {
  const idx = list.findIndex((g) => g.goal_id === next.goal_id);
  return sortGoals(idx >= 0 ? list.map((g, i) => (i === idx ? next : g)) : [next, ...list]);
}

export function formatGoalError(err: unknown): string {
  return err instanceof ApiError || err instanceof Error ? err.message : "Agent OS 请求失败";
}

export function refreshedGoalSelection(
  goals: readonly AgentOsGoal[],
  previous?: GoalSelection,
): GoalSelection {
  const id = previous?.activeGoalId;
  const keep = id === null || goals.some((g) => g.goal_id === id);
  return { goals, activeGoalId: keep ? (id ?? null) : (goals[0]?.goal_id ?? null) };
}

export function createResumeIdempotencyKey(goalId: string): string {
  const suffix =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  return `resume-${goalId}-${suffix}`;
}

export function useGoalSelections(workspaceId: string | null, ids: readonly string[]) {
  const [byWorkspace, setByWorkspace] = useState(new Map<string, GoalSelection>());
  useEffect(() => {
    if ([...byWorkspace.keys()].some((id) => !ids.includes(id))) {
      setByWorkspace((prev) => new Map([...prev].filter(([id]) => ids.includes(id))));
    }
  }, [byWorkspace, ids]);
  const update = useCallback(
    (apply: (previous: GoalSelection | undefined) => GoalSelection) => {
      if (workspaceId)
        setByWorkspace((prev) => new Map(prev).set(workspaceId, apply(prev.get(workspaceId))));
    },
    [workspaceId],
  );
  const select = useCallback(
    (activeGoalId: string | null) =>
      update((prev) => ({ ...(prev ?? EMPTY_GOAL_SELECTION), activeGoalId })),
    [update],
  );
  return {
    ...((workspaceId ? byWorkspace.get(workspaceId) : null) ?? EMPTY_GOAL_SELECTION),
    update,
    select,
  };
}
