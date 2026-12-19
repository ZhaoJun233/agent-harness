import { useState, useSyncExternalStore } from "react";
import type { AgentOsPreset, PermissionMode } from "../types/agentOs";
import { OfficialPreset, type SettingsDefaults } from "../types/settingsDefaults";

interface DraftOptions {
  readonly workspaceId?: string | null;
  readonly goalId?: string | null;
  readonly draftStore?: GoalDraftStore;
  readonly defaults?: SettingsDefaults | null;
  readonly presets: readonly AgentOsPreset[];
}

function resolvePreset(preset: AgentOsPreset, defaults?: SettingsDefaults | null) {
  const key = OfficialPreset.safeParse(preset.preset_id);
  const override = key.success ? defaults?.preset_defaults[key.data] : null;
  return {
    ...preset,
    model_name: override?.model_name ?? preset.model_name,
    reasoning_effort: override?.reasoning_effort ?? preset.reasoning_effort,
  };
}

export function initialDraft({ workspaceId, presets, defaults }: DraftOptions) {
  const selected = presets.find((p) => p.preset_id === defaults?.selected_preset_id);
  const current = selected ?? presets.find((p) => p.available) ?? presets[0];
  const dirs: readonly string[] = workspaceId
    ? (defaults?.workspace_reference_dirs[workspaceId] ?? [])
    : [];
  const permission: PermissionMode = defaults?.default_permission_mode ?? "auto";
  return {
    text: "",
    defaults,
    limits: { tokens: "", currency: "", minor: "" },
    presets: presets.map((preset) => resolvePreset(preset, defaults)),
    id: current?.preset_id,
    effort: null as string | null,
    permission,
    dirs,
    confirmed: false,
  };
}

type Draft = ReturnType<typeof initialDraft>;
export type GoalDraftStore = ReturnType<typeof createGoalDraftStore>;

// Only edited drafts are stored. The shell owns the store; only the composer subscribes.
export function createGoalDraftStore() {
  const drafts = new Map<string, Draft>();
  const listeners = new Set<() => void>();
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    get: (key: string) => drafts.get(key),
    update(key: string, draft: Draft | undefined) {
      if (draft) drafts.set(key, draft);
      else drafts.delete(key);
      for (const listener of listeners) listener();
    },
  };
}

export function useGoalDraft(options: DraftOptions) {
  const [fallback] = useState(createGoalDraftStore);
  const store = options.draftStore ?? fallback;
  const key = JSON.stringify([options.workspaceId, options.goalId ?? null]);
  const edited = useSyncExternalStore(store.subscribe, () => store.get(key));
  const draft = edited ?? initialDraft(options);
  const presets = draft.presets.length
    ? draft.presets
    : options.presets.map((preset) => resolvePreset(preset, draft.defaults));
  const currentPreset =
    presets.find((p) => p.preset_id === draft.id) ??
    presets.find((p) => p.available) ??
    presets[0] ??
    null;
  const change = (patch: Partial<Draft>) =>
    store.update(key, { ...draft, ...store.get(key), presets, ...patch });
  const confirmPermission = (workspace: string) =>
    draft.permission !== "full_access" ||
    draft.confirmed ||
    window.confirm(
      `确认在 ${workspace} 的隔离 Git Worktree 内为此新 Goal 启用完全权限？常规审批将被跳过。`,
    );
  return {
    draft: draft.text,
    presets,
    currentPreset,
    presetId: currentPreset?.preset_id ?? "claude",
    effort: draft.effort ?? currentPreset?.reasoning_effort ?? "high",
    permMode: draft.permission,
    refDirs: draft.dirs,
    setText: (text: string) => change({ text }),
    setPreset: (id: string) => change({ id, effort: null }),
    setEffort: (effort: string) => change({ effort }),
    // 仅本次草稿内主动点选完全权限算作确认；从默认值继承时发送前必须再确认。
    setPermission: (permission: PermissionMode) =>
      change({ permission, confirmed: permission === "full_access" }),
    setDirs: (dirs: readonly string[]) => change({ dirs }),
    dirty: edited !== undefined,
    limits: draft.limits,
    setLimits: (limits: Draft["limits"]) => change({ limits }),
    reset: () => {
      if (store.get(key) === edited) store.update(key, undefined);
    },
    confirmPermission,
  };
}
