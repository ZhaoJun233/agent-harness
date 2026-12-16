import { useEffect, useState } from "react";
import type { AgentSlotState } from "../types/protocol";
import { makeBusyKey, makeTerminalKey, type WorkspaceSlice } from "../types/workspaces";
import { isSlotBusy } from "./useWorkbenchLayout";

export interface MountedTerminalEntry {
  readonly key: string;
  readonly workspaceId: string;
  readonly slot: AgentSlotState;
}

function parseTerminalKey(key: string): { readonly workspaceId: string; readonly agentId: string } {
  const idx = key.indexOf(":");
  if (idx === -1) return { workspaceId: "", agentId: key };
  return { workspaceId: key.slice(0, idx), agentId: key.slice(idx + 1) };
}

function idleFallbackSlot(agentId: string): AgentSlotState {
  return {
    agent_id: agentId,
    status: "IDLE",
    pid: null,
    current_task_id: null,
    preset_id: "shell",
    worktree_id: null,
    worktree_path: null,
    last_error: null,
  };
}

function collectBusyWorkspaceKeys(
  openWorkspaceIds: readonly string[],
  workspacesById: Readonly<Record<string, WorkspaceSlice>>,
  target: Set<string>,
): void {
  for (const wsId of openWorkspaceIds) {
    const agents = workspacesById[wsId]?.agents ?? [];
    for (const slot of agents) {
      if (isSlotBusy(slot)) target.add(makeTerminalKey(wsId, slot.agent_id));
    }
  }
}

function reconcileMountedTerminalKeys(
  prevKeys: readonly string[],
  openWorkspaceIds: readonly string[],
  activeWorkspaceId: string | null,
  activeSlots: readonly AgentSlotState[],
  workspacesById: Readonly<Record<string, WorkspaceSlice>>,
): readonly string[] {
  const openSet = new Set(openWorkspaceIds);
  if (activeWorkspaceId) openSet.add(activeWorkspaceId);

  const nextSet = new Set<string>();
  for (const key of prevKeys) {
    if (openSet.has(parseTerminalKey(key).workspaceId)) nextSet.add(key);
  }
  if (activeWorkspaceId) {
    for (const slot of activeSlots) nextSet.add(makeTerminalKey(activeWorkspaceId, slot.agent_id));
  }
  collectBusyWorkspaceKeys(openWorkspaceIds, workspacesById, nextSet);
  return Array.from(nextSet);
}

export const isTerminalPaneBusy = (
  busyKeys: ReadonlySet<string>,
  workspaceId: string,
  agentId: string,
): boolean =>
  busyKeys.has(makeBusyKey(workspaceId, `start-${agentId}`)) ||
  busyKeys.has(makeBusyKey(workspaceId, `kill-${agentId}`));

export function resolveEntryAliases(
  inActive: boolean,
  workspaceId: string,
  activeAliases: Readonly<Record<string, string>>,
  workspacesById: Readonly<Record<string, WorkspaceSlice>>,
  aliasesByRepo: Readonly<Record<string, Readonly<Record<string, string>>>>,
): Readonly<Record<string, string>> {
  if (inActive) return activeAliases;
  const repo = workspacesById[workspaceId]?.summary.repo_root;
  return repo && Object.hasOwn(aliasesByRepo, repo) ? (aliasesByRepo[repo] ?? {}) : {};
}

function sameTerminalKeyList(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function resolveMountedEntries(
  keys: readonly string[],
  activeWorkspaceId: string | null,
  activeSlots: readonly AgentSlotState[],
  workspacesById: Readonly<Record<string, WorkspaceSlice>>,
): readonly MountedTerminalEntry[] {
  const activeByAgent = new Map(activeSlots.map((slot) => [slot.agent_id, slot]));
  return keys.map((key) => {
    const { workspaceId, agentId } = parseTerminalKey(key);
    const fromActive = workspaceId === activeWorkspaceId ? activeByAgent.get(agentId) : undefined;
    const fromSlice = workspacesById[workspaceId]?.agents.find((s) => s.agent_id === agentId);
    return {
      key,
      workspaceId,
      slot: fromActive ?? fromSlice ?? idleFallbackSlot(agentId),
    };
  });
}

export function useTerminalResidents(
  workspaceOrder: readonly string[],
  activeWorkspaceId: string | null,
  slots: readonly AgentSlotState[],
  workspacesById: Readonly<Record<string, WorkspaceSlice>>,
  terminalOpen: boolean,
) {
  const [closed, setClosed] = useState<readonly string[]>([]);
  const [mountedKeys, setMountedKeys] = useState<readonly string[]>(() =>
    reconcileMountedTerminalKeys([], workspaceOrder, activeWorkspaceId, slots, workspacesById),
  );

  // The last slot stays in layout preferences when the terminal canvas closes.
  // Suppress killed keys (including busy snapshots) until explicitly reopened.
  const reopened = new Set(
    terminalOpen && activeWorkspaceId
      ? slots.map((slot) => makeTerminalKey(activeWorkspaceId, slot.agent_id))
      : [],
  );
  const excluded = closed.filter(
    (key) =>
      !reopened.has(key) &&
      (parseTerminalKey(key).workspaceId === activeWorkspaceId ||
        workspaceOrder.includes(parseTerminalKey(key).workspaceId)),
  );
  useEffect(() => {
    if (excluded.length !== closed.length) setClosed(excluded);
  }, [closed, excluded]);
  const effectiveKeys = reconcileMountedTerminalKeys(
    mountedKeys,
    workspaceOrder,
    activeWorkspaceId,
    slots,
    workspacesById,
  ).filter((key) => !excluded.includes(key));
  useEffect(() => {
    if (!sameTerminalKeyList(mountedKeys, effectiveKeys)) setMountedKeys(effectiveKeys);
  }, [effectiveKeys, mountedKeys]);

  return {
    entries: resolveMountedEntries(effectiveKeys, activeWorkspaceId, slots, workspacesById),
    release(agentId: string) {
      if (activeWorkspaceId)
        setClosed((prev) => [...prev, makeTerminalKey(activeWorkspaceId, agentId)]);
    },
  };
}
