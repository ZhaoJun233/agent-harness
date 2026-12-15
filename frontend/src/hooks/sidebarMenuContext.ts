import type { AgentSlotState, CliPresetId } from "../types/protocol";
import type { WorkspaceSlice } from "../types/workspaces";
import { buildVisibleSlots } from "./useWorkbenchLayout";

export interface SidebarMenuInput {
  readonly menu: { readonly wsId: string; readonly agentId: string } | null;
  readonly workspacesById: Readonly<Record<string, WorkspaceSlice>>;
  readonly aliasesByRepo: Readonly<Record<string, Readonly<Record<string, string>>>>;
  readonly activeWorkspaceId: string | null;
  readonly slots: readonly AgentSlotState[];
  readonly defaultPreset: CliPresetId;
  readonly presetReady: boolean;
}

export function resolveSidebarMenuContext(input: SidebarMenuInput) {
  const { menu } = input;
  if (!menu) return { slot: null, repoRoot: null, repoAliases: {}, canStart: false };
  const slice = input.workspacesById[menu.wsId] ?? null;
  const repoRoot = slice?.summary.repo_root ?? null;
  const repoAliases =
    repoRoot && Object.hasOwn(input.aliasesByRepo, repoRoot)
      ? (input.aliasesByRepo[repoRoot] ?? {})
      : {};
  const candidates =
    menu.wsId === input.activeWorkspaceId
      ? input.slots
      : slice
        ? buildVisibleSlots(
            slice.agents,
            Math.min(Math.max(2, slice.agents.length), 4),
            input.defaultPreset,
          )
        : [];
  const slot =
    candidates.find((s) => s.agent_id === menu.agentId) ??
    slice?.agents.find((s) => s.agent_id === menu.agentId) ??
    null;
  return {
    slot,
    repoRoot,
    repoAliases,
    canStart: input.presetReady && Boolean(slice && !slice.orchestratorRunning),
  };
}
