import {
  type DefaultsPatch,
  OfficialPreset,
  type SettingsDefaults,
} from "../types/settingsDefaults";

type Preset = NonNullable<
  SettingsDefaults["preset_defaults"][keyof SettingsDefaults["preset_defaults"]]
>;
const emptyPreset: Preset = { model_name: null, reasoning_effort: null };

export function changes(
  base: SettingsDefaults,
  draft: SettingsDefaults,
  workspaceId: string | null,
) {
  const patch: DefaultsPatch = { version: base.version };
  if (base.selected_preset_id !== draft.selected_preset_id)
    patch.selected_preset_id = draft.selected_preset_id;
  if (base.default_permission_mode !== draft.default_permission_mode)
    patch.default_permission_mode = draft.default_permission_mode;
  const presets = changedPresets(base, draft);
  if (Object.keys(presets).length) patch.preset_defaults = presets;
  if (workspaceId) {
    const dirs = draft.workspace_reference_dirs[workspaceId] ?? [];
    if (JSON.stringify(base.workspace_reference_dirs[workspaceId] ?? []) !== JSON.stringify(dirs))
      patch.workspace_reference_dirs = { [workspaceId]: dirs };
  }
  return patch;
}

function changedPresets(base: SettingsDefaults, draft: SettingsDefaults) {
  const updates: NonNullable<DefaultsPatch["preset_defaults"]> = {};
  for (const id of OfficialPreset.options) {
    const before = base.preset_defaults[id] ?? emptyPreset;
    const after = draft.preset_defaults[id] ?? emptyPreset;
    const delta: Partial<Preset> = {};
    const model = after.model_name?.trim() || null;
    if (model !== before.model_name) delta.model_name = model;
    if (after.reasoning_effort !== before.reasoning_effort)
      delta.reasoning_effort = after.reasoning_effort;
    if (Object.keys(delta).length) updates[id] = delta;
  }
  return updates;
}

function rebase(base: SettingsDefaults, patch?: DefaultsPatch): SettingsDefaults {
  if (!patch) return base;
  const presets = { ...base.preset_defaults };
  for (const id of OfficialPreset.options) {
    const delta = patch.preset_defaults?.[id];
    if (delta) presets[id] = { ...emptyPreset, ...presets[id], ...delta };
  }
  return {
    ...base,
    selected_preset_id:
      patch.selected_preset_id === undefined ? base.selected_preset_id : patch.selected_preset_id,
    default_permission_mode: patch.default_permission_mode ?? base.default_permission_mode,
    preset_defaults: presets,
    workspace_reference_dirs: {
      ...base.workspace_reference_dirs,
      ...patch.workspace_reference_dirs,
    },
  };
}

export interface SettingsState {
  base: SettingsDefaults | null;
  draft: SettingsDefaults | null;
  conflict: boolean;
}

// Directory deltas live alongside global edits but only the active workspace is sent.
function pendingChanges(base: SettingsDefaults, draft: SettingsDefaults) {
  const patch = changes(base, draft, null);
  const directories: SettingsDefaults["workspace_reference_dirs"] = {};
  for (const [id, dirs] of Object.entries(draft.workspace_reference_dirs)) {
    if (JSON.stringify(base.workspace_reference_dirs[id] ?? []) !== JSON.stringify(dirs))
      directories[id] = dirs;
  }
  if (Object.keys(directories).length) patch.workspace_reference_dirs = directories;
  return patch;
}

function overlaps(local: DefaultsPatch, remote: DefaultsPatch) {
  for (const field of ["selected_preset_id", "default_permission_mode"] as const) {
    if (local[field] !== undefined && remote[field] !== undefined && local[field] !== remote[field])
      return true;
  }
  for (const id of OfficialPreset.options) {
    const a = local.preset_defaults?.[id];
    const b = remote.preset_defaults?.[id];
    if (a && b && presetConflict(a, b)) return true;
  }
  return Object.entries(local.workspace_reference_dirs ?? {}).some(([id, dirs]) => {
    const next = remote.workspace_reference_dirs?.[id];
    return next !== undefined && JSON.stringify(next) !== JSON.stringify(dirs);
  });
}

function presetConflict(a: Partial<Preset>, b: Partial<Preset>) {
  return (["model_name", "reasoning_effort"] as const).some(
    (field) => a[field] !== undefined && b[field] !== undefined && a[field] !== b[field],
  );
}

export function mergeDefaults(
  state: SettingsState,
  result: SettingsDefaults,
  options: { saved?: DefaultsPatch; reload?: boolean; discard?: string | null } = {},
): SettingsState {
  const { base, draft } = state;
  if (!base || !draft) return { base: result, draft: result, conflict: false };
  if (result.version < base.version) return state;
  // Remove only the acknowledged edits. E.g. a later edit in B may even revert a pending A write.
  const ancestor = rebase(base, options.saved);
  const local = pendingChanges(ancestor, draft);
  if (options.discard !== undefined) {
    const dirs = { ...local.workspace_reference_dirs };
    if (options.discard) delete dirs[options.discard];
    return {
      base: result,
      draft: rebase(result, { version: result.version, workspace_reference_dirs: dirs }),
      conflict: false,
    };
  }
  const remote = pendingChanges(ancestor, result);
  const conflict = !options.reload && (state.conflict || overlaps(local, remote));
  return { base: result, draft: rebase(result, local), conflict };
}
