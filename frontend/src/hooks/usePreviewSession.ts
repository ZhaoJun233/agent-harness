import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createApiClient } from "../services/apiClient";
import {
  type DesignNoteResponse,
  mergeConsoleErrors,
  normalizePreviewTargetUrl,
  type PreviewViewportPreset,
} from "../types/designMode";
import {
  buildConnectOutcomePatch,
  CLEARED_SESSION_PATCH,
  closeOrphanedSession,
  createPreviewSessionRefs,
  hydrateWorkspacePreview,
  INITIAL_PREVIEW_RUNTIME,
  type PreviewApi,
  type PreviewFeedback,
  type PreviewRuntimeState,
  readRecentPreviewUrls,
  replacePreviewSession,
  resetPreviewRefsForWorkspace,
  runCreateDesignNote,
  runProbePortsAndCdp,
  saveRecentPreviewUrl,
} from "./previewSessionHelpers";
import { usePreviewBridge } from "./usePreviewBridge";

export type { PreviewApi, PreviewFeedback };

export interface UsePreviewSessionOptions {
  readonly workspaceId: string | null;
  readonly active?: boolean;
  readonly api?: PreviewApi;
}

export function usePreviewSession(options: UsePreviewSessionOptions) {
  const { workspaceId, active = false, api: injectedApi } = options;
  const defaultApi = useMemo(() => createApiClient(), []);
  const api = injectedApi ?? defaultApi;

  const [urlInput, setUrlInput] = useState("http://127.0.0.1:5173");
  const [recentUrls, setRecentUrls] = useState<readonly string[]>(readRecentPreviewUrls);
  const [viewportPreset, setViewportPreset] = useState<PreviewViewportPreset>("desktop");
  const [captureWithCdp, setCaptureWithCdp] = useState(false);
  const [runtime, setRuntime] = useState<PreviewRuntimeState>(INITIAL_PREVIEW_RUNTIME);

  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const stateRefs = useRef(createPreviewSessionRefs(workspaceId, active));
  const runtimeRef = useRef(runtime);
  runtimeRef.current = runtime;
  const patch = useCallback(
    (next: Partial<PreviewRuntimeState>): void => setRuntime((prev) => ({ ...prev, ...next })),
    [],
  );

  const bridge = usePreviewBridge({
    iframeRef,
    session: runtime.session,
    designMode: runtime.designMode,
    onBridgeReady: () => patch({ bridgeReady: true }),
    onElementSelected: (next) =>
      setRuntime((prev) => ({
        ...prev,
        bridgeReady: true,
        selection: next,
        noteFeedback: null,
        consoleErrors: mergeConsoleErrors(next.consoleErrors, prev.consoleErrors),
      })),
    onSelectionCleared: () => patch({ selection: null, noteFeedback: null }),
    onConsoleErrors: (errors) => patch({ consoleErrors: errors }),
    onNavigationReset: () => patch({ selection: null, bridgeReady: false, noteFeedback: null }),
  });

  useEffect(() => {
    if (stateRefs.current.prevWsId === workspaceId) return;
    resetPreviewRefsForWorkspace(stateRefs.current, workspaceId);
    runtimeRef.current = INITIAL_PREVIEW_RUNTIME;
    setRuntime(INITIAL_PREVIEW_RUNTIME);
  }, [workspaceId]);

  useEffect(() => {
    if (stateRefs.current.prevActive && !active) patch({ bridgeReady: false, selection: null });
    stateRefs.current.prevActive = active;
  }, [active, patch]);

  const applyCdpStatus = useCallback(
    (cdpStatus: PreviewRuntimeState["cdpStatus"]): void => {
      patch({ cdpStatus });
      if (cdpStatus && !cdpStatus.available) setCaptureWithCdp(false);
    },
    [patch],
  );

  const probePorts = useCallback(async (): Promise<void> => {
    if (!workspaceId) return;
    const epoch = stateRefs.current.wsEpoch;
    await runProbePortsAndCdp({
      api,
      workspaceId,
      needCdp: runtimeRef.current.cdpStatus === null,
      isStale: () => epoch !== stateRefs.current.wsEpoch,
      onCdpStatus: (cdpStatus) => {
        stateRefs.current.probedWs = workspaceId;
        applyCdpStatus(cdpStatus);
      },
      onResult: patch,
    });
  }, [api, applyCdpStatus, patch, workspaceId]);

  useEffect(() => {
    const refs = stateRefs.current;
    if (!active || !workspaceId || refs.probedWs === workspaceId) return;
    refs.probedWs = workspaceId;
    const epoch = refs.wsEpoch;
    const opSeq = ++refs.opSeq;
    hydrateWorkspacePreview({
      api,
      workspaceId,
      isWorkspaceStale: () => epoch !== refs.wsEpoch,
      isSessionOpStale: () => opSeq !== refs.opSeq,
      hasSession: () => runtimeRef.current.session !== null,
      onCdpStatus: applyCdpStatus,
      onCdpError: () => {
        if (refs.probedWs === workspaceId) refs.probedWs = null;
      },
      onRestoreSession: (session) => {
        patch({ session });
        setUrlInput(session.target_url);
      },
      onPortsPatch: patch,
    });
  }, [active, api, applyCdpStatus, patch, workspaceId]);

  const connect = useCallback(
    async (rawUrl?: string): Promise<void> => {
      const refs = stateRefs.current;
      if (!workspaceId || refs.connecting) return;
      const target = normalizePreviewTargetUrl(rawUrl ?? urlInput);
      if (!target) {
        patch({ error: "请输入本地回环服务地址（例如 http://127.0.0.1:5173）" });
        return;
      }
      const epoch = refs.wsEpoch;
      const opSeq = ++refs.opSeq;
      refs.connecting = true;
      setUrlInput(target);
      patch({ error: null, noteFeedback: null, connecting: true });
      const result = await replacePreviewSession(
        api,
        workspaceId,
        target,
        runtimeRef.current.session,
      );
      if (epoch !== refs.wsEpoch || opSeq !== refs.opSeq) {
        closeOrphanedSession(api, workspaceId, result);
        return;
      }
      refs.connecting = false;
      patch(buildConnectOutcomePatch(result));
      if (result.ok) setRecentUrls((prev) => saveRecentPreviewUrl(prev, target));
    },
    [api, patch, urlInput, workspaceId],
  );

  const disconnect = useCallback(async (): Promise<void> => {
    stateRefs.current.opSeq += 1;
    stateRefs.current.connecting = false;
    const activeSession = runtimeRef.current.session;
    runtimeRef.current = { ...runtimeRef.current, ...CLEARED_SESSION_PATCH, connecting: false };
    patch({ ...CLEARED_SESSION_PATCH, connecting: false });
    if (!workspaceId || !activeSession) return;
    await api.closePreviewSession(workspaceId, activeSession.session_id).catch(() => undefined);
  }, [api, patch, workspaceId]);

  const reload = useCallback((): void => {
    setRuntime((prev) => ({
      ...prev,
      bridgeReady: false,
      selection: null,
      noteFeedback: null,
      reloadNonce: prev.reloadNonce + 1,
    }));
  }, []);

  const toggleDesignMode = useCallback((): void => {
    setRuntime((prev) =>
      prev.designMode
        ? { ...prev, designMode: false, selection: null, noteFeedback: null }
        : { ...prev, designMode: true },
    );
  }, []);

  const clearSelection = useCallback((): void => {
    patch({ selection: null, noteFeedback: null });
    bridge.sendClearSelection();
  }, [bridge, patch]);

  const submitDesignNote = useCallback(
    async (userNote: string): Promise<DesignNoteResponse | null> => {
      const refs = stateRefs.current;
      const current = runtimeRef.current;
      if (refs.savingNote || !workspaceId || !current.selection || !userNote.trim()) return null;
      const epoch = refs.wsEpoch;
      refs.savingNote = true;
      patch({ savingNote: true, noteFeedback: null });
      try {
        const effectiveCdp = current.cdpStatus?.available === false ? false : captureWithCdp;
        const result = await runCreateDesignNote({
          api,
          workspaceId,
          runtime: current,
          userNote,
          captureWithCdp: effectiveCdp,
        });
        if (epoch !== refs.wsEpoch) return null;
        patch({ savingNote: false, noteFeedback: result.feedback });
        return result.ok ? result.response : null;
      } finally {
        if (epoch === refs.wsEpoch) refs.savingNote = false;
      }
    },
    [api, captureWithCdp, patch, workspaceId],
  );

  return {
    ...runtime,
    iframeRef,
    urlInput,
    setUrlInput,
    recentUrls,
    viewportPreset,
    setViewportPreset,
    captureWithCdp,
    setCaptureWithCdp,
    probePorts,
    connect,
    disconnect,
    reload,
    toggleDesignMode,
    clearSelection,
    submitDesignNote,
    navigateHierarchy: bridge.navigateHierarchy,
    onIframeLoad: bridge.onIframeLoad,
  };
}

export type PreviewSessionHandle = ReturnType<typeof usePreviewSession>;
