import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createAgentOsApi } from "../services/agentOsApi";
import { ApiError } from "../services/apiErrors";
import type { AgentOsGoal, AgentOsPreset, PermissionMode, SkillSummary } from "../types/agentOs";
import type { CreateGoalPayload } from "../types/agentOsPayloads";
import { subscribeAgentOsEvent } from "./agentOsEventBus";
import { useResidentTranscript } from "./useResidentTranscript";

export interface UseGoalSessionOptions {
  readonly workspaceId: string | null;
  readonly workspaceIds?: readonly string[];
  readonly apiBaseUrl?: string;
  readonly enabled?: boolean;
}

function sortGoals(list: readonly AgentOsGoal[]): readonly AgentOsGoal[] {
  return [...list].sort((a, b) => b.updated_at.localeCompare(a.updated_at));
}

function upsertGoal(list: readonly AgentOsGoal[], next: AgentOsGoal): readonly AgentOsGoal[] {
  const idx = list.findIndex((g) => g.goal_id === next.goal_id);
  return sortGoals(idx >= 0 ? list.map((g, i) => (i === idx ? next : g)) : [next, ...list]);
}

function formatErr(err: unknown): string {
  return err instanceof ApiError || err instanceof Error ? err.message : "Agent OS 请求失败";
}

interface Selection {
  readonly goals: readonly AgentOsGoal[];
  readonly activeGoalId: string | null;
}
const empty: Selection = { goals: [], activeGoalId: null };

function useSelections(workspaceId: string | null, ids: readonly string[]) {
  const [byWorkspace, setByWorkspace] = useState(new Map<string, Selection>());
  useEffect(() => {
    if ([...byWorkspace.keys()].some((id) => !ids.includes(id))) {
      setByWorkspace((prev) => new Map([...prev].filter(([id]) => ids.includes(id))));
    }
  }, [byWorkspace, ids]);
  const update = useCallback(
    (apply: (previous: Selection | undefined) => Selection) => {
      if (workspaceId)
        setByWorkspace((prev) => new Map(prev).set(workspaceId, apply(prev.get(workspaceId))));
    },
    [workspaceId],
  );
  const select = useCallback(
    (activeGoalId: string | null) => update((prev) => ({ ...(prev ?? empty), activeGoalId })),
    [update],
  );
  return { ...((workspaceId ? byWorkspace.get(workspaceId) : null) ?? empty), update, select };
}

function refreshed(goals: readonly AgentOsGoal[], previous?: Selection): Selection {
  const id = previous?.activeGoalId;
  const keep = id === null || goals.some((g) => g.goal_id === id);
  return { goals, activeGoalId: keep ? (id ?? null) : (goals[0]?.goal_id ?? null) };
}

export function useGoalSession(options: UseGoalSessionOptions) {
  const { workspaceId, apiBaseUrl, enabled = true } = options;
  const api = useMemo(() => createAgentOsApi(apiBaseUrl), [apiBaseUrl]);
  const [agentOsPresets, setAgentOsPresets] = useState<readonly AgentOsPreset[]>([]);
  const ids = enabled ? (options.workspaceIds ?? (workspaceId ? [workspaceId] : [])) : [];
  const current = enabled ? workspaceId : null;
  const { goals, activeGoalId, update, select } = useSelections(current, ids);
  const { transcript, transcriptStatus } = useResidentTranscript(api, ids, current, activeGoalId);
  const [skills, setSkills] = useState<readonly SkillSummary[]>([]);
  const pending = useRef(new Map<string, symbol>());
  const [submittingKeys, setSubmittingKeys] = useState<ReadonlySet<string>>(new Set());
  const submitting = submittingKeys.has(JSON.stringify([workspaceId, activeGoalId]));
  const [goalError, setGoalError] = useState<string | null>(null);
  const workspaceIdRef = useRef<string | null>(workspaceId);
  const loadSeqRef = useRef(0);
  workspaceIdRef.current = workspaceId;

  useEffect(() => {
    if (!enabled) return;
    let alive = true;
    void api
      .listAgentOsPresets()
      .then((list) => alive && setAgentOsPresets(list))
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [api, enabled]);

  const refreshGoals = useCallback(async (): Promise<void> => {
    const seq = ++loadSeqRef.current;
    const originWs = workspaceId;
    if (!enabled || !originWs) {
      setSkills([]);
      return;
    }
    const [goalsRes, skillsRes] = await Promise.allSettled([
      api.listGoals(originWs),
      api.listWorkspaceSkills(originWs),
    ]);
    if (seq !== loadSeqRef.current || workspaceIdRef.current !== originWs) return;
    if (goalsRes.status === "fulfilled") {
      const sorted = sortGoals(goalsRes.value);
      update((prev) => refreshed(sorted, prev));
    }
    setSkills(skillsRes.status === "fulfilled" ? skillsRes.value.skills : []);
  }, [api, enabled, workspaceId, update]);

  useEffect(() => {
    setSkills([]);
    setGoalError(null);
    void refreshGoals();
    return () => {
      loadSeqRef.current += 1;
    };
  }, [refreshGoals]);

  useEffect(() => {
    if (!enabled || !workspaceId) return;
    return subscribeAgentOsEvent((ev) => {
      if (ev.workspace_id === workspaceId && ev.type === "goal_updated") {
        update((prev = empty) => ({ ...prev, goals: upsertGoal(prev.goals, ev.payload) }));
      }
    });
  }, [enabled, workspaceId, update]);

  const activeGoal = useMemo(
    () => goals.find((g) => g.goal_id === activeGoalId) ?? null,
    [activeGoalId, goals],
  );

  const commitGoalResult = useCallback(
    (originWs: string, result: AgentOsGoal, select: boolean): void => {
      if (workspaceIdRef.current !== originWs || result.workspace_id !== originWs) return;
      update((prev = empty) => ({
        goals: upsertGoal(prev.goals, result),
        activeGoalId: select ? result.goal_id : prev.activeGoalId,
      }));
    },
    [update],
  );

  const beginDraft = useCallback((ws: string, goalId: string | null) => {
    const key = JSON.stringify([ws, goalId]);
    if (pending.current.has(key)) return null;
    const request = Symbol();
    pending.current.set(key, request);
    setSubmittingKeys(new Set(pending.current.keys()));
    return () => {
      if (pending.current.get(key) !== request) return;
      pending.current.delete(key);
      setSubmittingKeys(new Set(pending.current.keys()));
    };
  }, []);

  const runGoalOp = useCallback(
    async (
      originWs: string,
      task: () => Promise<AgentOsGoal>,
      select = false,
      draftGoalId?: string | null,
    ) => {
      // null denotes a new Goal; permission and cancellation operations omit the draft key.
      const release = draftGoalId === undefined ? undefined : beginDraft(originWs, draftGoalId);
      if (release === null) return null;
      setGoalError(null);
      try {
        const result = await task();
        commitGoalResult(originWs, result, select);
        return result;
      } catch (err) {
        if (workspaceIdRef.current === originWs) setGoalError(formatErr(err));
        return null;
      } finally {
        release?.();
      }
    },
    [beginDraft, commitGoalResult],
  );

  const createGoal = useCallback(
    (payload: CreateGoalPayload) =>
      workspaceId
        ? runGoalOp(workspaceId, () => api.createGoal(workspaceId, payload), true, null)
        : Promise.resolve(null),
    [api, runGoalOp, workspaceId],
  );
  const sendGoalMessage = useCallback(
    (content: string) =>
      workspaceId && activeGoalId
        ? runGoalOp(
            workspaceId,
            () => api.sendGoalMessage(workspaceId, activeGoalId, content),
            false,
            activeGoalId,
          )
        : Promise.resolve(null),
    [activeGoalId, api, runGoalOp, workspaceId],
  );
  const updatePermission = useCallback(
    (mode: PermissionMode, reasoningEffort?: string | null) =>
      workspaceId && activeGoalId
        ? runGoalOp(workspaceId, () =>
            api.updateGoalPermission(workspaceId, activeGoalId, {
              permission_mode: mode,
              ...(reasoningEffort !== undefined ? { reasoning_effort: reasoningEffort } : {}),
            }),
          )
        : Promise.resolve(null),
    [activeGoalId, api, runGoalOp, workspaceId],
  );
  const cancelGoal = useCallback(
    () =>
      workspaceId && activeGoalId
        ? runGoalOp(workspaceId, () => api.cancelGoal(workspaceId, activeGoalId))
        : Promise.resolve(null),
    [activeGoalId, api, runGoalOp, workspaceId],
  );
  const startNewChat = useCallback((): void => {
    select(null);
    setGoalError(null);
  }, [select]);
  const dismissGoalError = useCallback((): void => setGoalError(null), []);

  return {
    agentOsPresets,
    goals,
    activeGoalId,
    activeGoal,
    transcript,
    transcriptStatus,
    skills,
    submitting,
    goalError,
    selectGoal: select,
    startNewChat,
    createGoal,
    sendGoalMessage,
    updatePermission,
    cancelGoal,
    refreshGoals,
    dismissGoalError,
  };
}
