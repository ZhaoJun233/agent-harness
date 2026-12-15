import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createAgentOsApi } from "../services/agentOsApi";
import { ApiError } from "../services/apiErrors";
import { createTranscriptSocket, mergeTranscriptEvents } from "../services/transcriptWs";
import type {
  AgentOsGoal,
  AgentOsPreset,
  PermissionMode,
  SkillSummary,
  TranscriptEvent,
} from "../types/agentOs";
import type { CreateGoalPayload } from "../types/agentOsPayloads";
import type { WsConnectionState } from "../types/protocol";
import { subscribeAgentOsEvent } from "./agentOsEventBus";

export interface UseGoalSessionOptions {
  readonly workspaceId: string | null;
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

export function useGoalSession(options: UseGoalSessionOptions) {
  const { workspaceId, apiBaseUrl, enabled = true } = options;
  const api = useMemo(() => createAgentOsApi(apiBaseUrl), [apiBaseUrl]);
  const [agentOsPresets, setAgentOsPresets] = useState<readonly AgentOsPreset[]>([]);
  const [goals, setGoals] = useState<readonly AgentOsGoal[]>([]);
  const [activeGoalId, setActiveGoalId] = useState<string | null>(null);
  const [transcript, setTranscript] = useState<readonly TranscriptEvent[]>([]);
  const [transcriptStatus, setTranscriptStatus] = useState<WsConnectionState>("closed");
  const [skills, setSkills] = useState<readonly SkillSummary[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [goalError, setGoalError] = useState<string | null>(null);
  const workspaceIdRef = useRef<string | null>(workspaceId);
  const activeGoalIdRef = useRef<string | null>(null);
  const loadSeqRef = useRef(0);
  workspaceIdRef.current = workspaceId;
  activeGoalIdRef.current = activeGoalId;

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
      setGoals([]);
      setSkills([]);
      setActiveGoalId(null);
      return;
    }
    const [goalsRes, skillsRes] = await Promise.allSettled([
      api.listGoals(originWs),
      api.listWorkspaceSkills(originWs),
    ]);
    if (seq !== loadSeqRef.current || workspaceIdRef.current !== originWs) return;
    if (goalsRes.status === "fulfilled") {
      const sorted = sortGoals(goalsRes.value);
      setGoals(sorted);
      setActiveGoalId((prev) =>
        prev && sorted.some((g) => g.goal_id === prev) ? prev : (sorted[0]?.goal_id ?? null),
      );
    } else {
      setGoals([]);
      setActiveGoalId(null);
    }
    setSkills(skillsRes.status === "fulfilled" ? skillsRes.value.skills : []);
  }, [api, enabled, workspaceId]);

  useEffect(() => {
    setGoals([]);
    setSkills([]);
    setActiveGoalId(null);
    setTranscript([]);
    setGoalError(null);
    setSubmitting(false);
    void refreshGoals();
    return () => {
      loadSeqRef.current += 1;
    };
  }, [refreshGoals]);

  useEffect(() => {
    if (!enabled || !workspaceId) return;
    return subscribeAgentOsEvent((ev) => {
      if (ev.workspace_id === workspaceId && ev.type === "goal_updated") {
        setGoals((prev) => upsertGoal(prev, ev.payload));
      }
    });
  }, [enabled, workspaceId]);

  useEffect(() => {
    if (!enabled || !workspaceId || !activeGoalId) {
      setTranscript([]);
      setTranscriptStatus("closed");
      return;
    }
    let alive = true;
    let handle: ReturnType<typeof createTranscriptSocket> | null = null;
    setTranscript([]);
    void api
      .listTranscriptAfter(workspaceId, activeGoalId, 0, 500)
      .catch(() => [] as readonly TranscriptEvent[])
      .then((initial) => {
        if (!alive || workspaceIdRef.current !== workspaceId) return;
        const merged = mergeTranscriptEvents([], initial);
        setTranscript(merged);
        handle = createTranscriptSocket({
          baseUrl: api.baseUrl,
          workspaceId,
          goalId: activeGoalId,
          initialAfterSeq: merged[merged.length - 1]?.seq ?? 0,
          onEvent: (ev) => {
            if (
              alive &&
              workspaceIdRef.current === workspaceId &&
              activeGoalIdRef.current === activeGoalId
            ) {
              setTranscript((prev) => mergeTranscriptEvents(prev, [ev]));
            }
          },
          onStatusChange: (status) => alive && setTranscriptStatus(status),
        });
      });
    return () => {
      alive = false;
      handle?.dispose();
    };
  }, [activeGoalId, api, enabled, workspaceId]);

  const activeGoal = useMemo(
    () => goals.find((g) => g.goal_id === activeGoalId) ?? null,
    [activeGoalId, goals],
  );

  const commitGoalResult = useCallback(
    (originWs: string, result: AgentOsGoal, select: boolean): void => {
      if (workspaceIdRef.current !== originWs || result.workspace_id !== originWs) return;
      setGoals((prev) => upsertGoal(prev, result));
      if (select) setActiveGoalId(result.goal_id);
    },
    [],
  );

  const runGoalOp = useCallback(
    async (originWs: string, task: () => Promise<AgentOsGoal>, select = false, track = false) => {
      if (track) setSubmitting(true);
      setGoalError(null);
      try {
        const result = await task();
        commitGoalResult(originWs, result, select);
        return result;
      } catch (err) {
        if (workspaceIdRef.current === originWs) setGoalError(formatErr(err));
        return null;
      } finally {
        if (track && workspaceIdRef.current === originWs) setSubmitting(false);
      }
    },
    [commitGoalResult],
  );

  const createGoal = useCallback(
    (payload: CreateGoalPayload) =>
      workspaceId
        ? runGoalOp(workspaceId, () => api.createGoal(workspaceId, payload), true, true)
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
            true,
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
    setActiveGoalId(null);
    setTranscript([]);
    setGoalError(null);
  }, []);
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
    selectGoal: setActiveGoalId,
    startNewChat,
    createGoal,
    sendGoalMessage,
    updatePermission,
    cancelGoal,
    refreshGoals,
    dismissGoalError,
  };
}
