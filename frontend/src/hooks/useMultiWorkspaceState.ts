import { useCallback, useMemo, useRef, useState } from "react";
import type { ScopedWsEvent } from "../types/protocol";
import type { HealthResponse, WorkspaceInfo, WorkspaceSummary } from "../types/workspaces";
import {
  applyScopedWsEvent,
  applyWorkspaceHydration,
  applyWorkspacesSnapshot,
  EMPTY_MULTI_WORKSPACE_STORE,
  type MultiWorkspaceStore,
  showWorkspace,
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
import type { FocusProjection, FocusUpdate } from "./workspaceFocusOrder";
import { applyVersionedMetadata } from "./workspaceGitMetadata";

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

export function useMultiWorkspaceState(focusOrder?: Pick<FocusProjection, "project" | "reset">) {
  const [store, setStore] = useState<MultiWorkspaceStore>(EMPTY_MULTI_WORKSPACE_STORE);
  const storeRef = useRef<MultiWorkspaceStore>(store);
  storeRef.current = store;

  const applySnapshot = useCallback(
    (update: FocusUpdate): void => {
      const projected =
        "showWorkspaceId" in update ? update : (focusOrder?.project(update) ?? update);
      setStore((prev) => {
        const next =
          "showWorkspaceId" in projected
            ? showWorkspace(prev, projected.showWorkspaceId)
            : applyWorkspacesSnapshot(prev, projected);
        storeRef.current = next;
        return next;
      });
    },
    [focusOrder],
  );

  const applyHydration = useCallback((wsId: string, data: WorkspaceHydrationPayload): void => {
    setStore((prev) => {
      const next = applyWorkspaceHydration(prev, wsId, data);
      storeRef.current = next;
      return next;
    });
  }, []);

  const applyMetadata = useCallback((items: readonly (WorkspaceInfo | WorkspaceSummary)[]) => {
    if (items.some((item) => item.metadata_version)) {
      setStore((prev) => applyVersionedMetadata(prev, items));
    }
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
    focusOrder?.reset();
    storeRef.current = EMPTY_MULTI_WORKSPACE_STORE;
    setStore(EMPTY_MULTI_WORKSPACE_STORE);
  }, [focusOrder]);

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
    applyMetadata,
    applyHydration,
    applyScopedEvent,
    seedFromHealth,
    clearAll,
  };
}
