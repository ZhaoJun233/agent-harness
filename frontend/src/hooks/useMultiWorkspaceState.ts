import { useCallback, useMemo, useRef, useState } from "react";
import type { ScopedWsEvent } from "../types/protocol";
import type { HealthResponse, WorkspacesSnapshotResponse } from "../types/workspaces";
import {
  applyScopedWsEvent,
  applyWorkspaceHydration,
  applyWorkspacesSnapshot,
  EMPTY_MULTI_WORKSPACE_STORE,
  type MultiWorkspaceStore,
  type WorkspaceHydrationPayload,
} from "./multiWorkspaceReducer";
import {
  collectWorkspacesNeedingHydrate,
  seedStoreFromHealth,
  selectActiveWorkspacesSummary,
  selectBackgroundApprovals,
  selectWorkspaceInfo,
} from "./multiWorkspaceSelectors";
import { isSlotBusy } from "./useWorkbenchLayout";

export {
  applyScopedWsEvent,
  applyWorkspaceHydration,
  applyWorkspacesSnapshot,
  collectWorkspacesNeedingHydrate,
  EMPTY_MULTI_WORKSPACE_STORE,
  type MultiWorkspaceStore,
  seedStoreFromHealth,
  selectActiveWorkspacesSummary,
  selectBackgroundApprovals,
  selectWorkspaceInfo,
  type WorkspaceHydrationPayload,
};

export function useMultiWorkspaceState() {
  const [store, setStore] = useState<MultiWorkspaceStore>(EMPTY_MULTI_WORKSPACE_STORE);
  const storeRef = useRef<MultiWorkspaceStore>(store);
  storeRef.current = store;

  const applySnapshot = useCallback((snapshot: WorkspacesSnapshotResponse): void => {
    setStore((prev) => {
      const next = applyWorkspacesSnapshot(prev, snapshot);
      storeRef.current = next;
      return next;
    });
  }, []);

  const applyHydration = useCallback((wsId: string, data: WorkspaceHydrationPayload): void => {
    setStore((prev) => {
      const next = applyWorkspaceHydration(prev, wsId, data);
      storeRef.current = next;
      return next;
    });
  }, []);

  const applyScopedEvent = useCallback((event: ScopedWsEvent): void => {
    setStore((prev) => {
      const next = applyScopedWsEvent(prev, event);
      storeRef.current = next;
      return next;
    });
  }, []);

  const seedFromHealth = useCallback((health: HealthResponse): void => {
    setStore((prev) => {
      const next = seedStoreFromHealth(prev, health);
      storeRef.current = next;
      return next;
    });
  }, []);

  const clearAll = useCallback((): void => {
    storeRef.current = EMPTY_MULTI_WORKSPACE_STORE;
    setStore(EMPTY_MULTI_WORKSPACE_STORE);
  }, []);

  const activeSlice = store.activeWorkspaceId
    ? (store.workspacesById[store.activeWorkspaceId] ?? null)
    : null;
  const workspace = useMemo(
    () => selectWorkspaceInfo(activeSlice, store.recentWorkspaces),
    [activeSlice, store.recentWorkspaces],
  );
  const backgroundApprovals = useMemo(() => selectBackgroundApprovals(store), [store]);
  const activeWorkspacesSummary = useMemo(() => selectActiveWorkspacesSummary(store), [store]);

  const activeWorkspaceHasWork = Boolean(
    activeSlice && (activeSlice.orchestratorRunning || activeSlice.agents.some(isSlotBusy)),
  );
  const totalActiveWork = activeWorkspacesSummary.length > 0;

  return {
    store,
    storeRef,
    activeSlice,
    workspace,
    tasks: activeSlice?.tasks ?? [],
    agents: activeSlice?.agents ?? [],
    orchestratorRunning: activeSlice?.orchestratorRunning ?? false,
    autoFixEnabled: activeSlice?.autoFixEnabled ?? true,
    approvals: activeSlice?.approvals ?? [],
    backgroundApprovals,
    activeWorkspacesSummary,
    activeWorkspaceHasWork,
    totalActiveWork,
    applySnapshot,
    applyHydration,
    applyScopedEvent,
    seedFromHealth,
    clearAll,
  };
}
