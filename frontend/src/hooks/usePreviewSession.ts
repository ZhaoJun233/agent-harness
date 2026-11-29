import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createApiClient } from "../services/apiClient";
import {
  type DesignNoteResponse,
  mergeConsoleErrors,
  normalizePreviewTargetUrl,
  type PreviewViewportPreset,
  toCreateDesignNoteRequest,
} from "../types/designMode";
import {
  CLEARED_SESSION_PATCH,
  closeOrphanedSession,
  formatPreviewError,
  INITIAL_PREVIEW_RUNTIME,
  type PreviewApi,
  type PreviewFeedback,
  type PreviewRuntimeState,
  readRecentPreviewUrls,
  replacePreviewSession,
  saveRecentPreviewUrl,
  usePreviewBridge,
} from "./usePreviewBridge";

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
  const [runtime, setRuntime] = useState<PreviewRuntimeState>(INITIAL_PREVIEW_RUNTIME);

  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const wsEpochRef = useRef(0);
  const prevWsIdRef = useRef<string | null>(workspaceId);
  const prevActiveRef = useRef(active);
  const probedWsRef = useRef<string | null>(null);
  const connectingRef = useRef(false);
  const runtimeRef = useRef(runtime);
  runtimeRef.current = runtime;

  const patch = useCallback((next: Partial<PreviewRuntimeState>): void => {
    setRuntime((prev) => ({ ...prev, ...next }));
  }, []);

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
  });

  useEffect(() => {
    if (prevWsIdRef.current === workspaceId) return;
    prevWsIdRef.current = workspaceId;
    wsEpochRef.current += 1;
    probedWsRef.current = null;
    connectingRef.current = false;
    runtimeRef.current = INITIAL_PREVIEW_RUNTIME;
    setRuntime(INITIAL_PREVIEW_RUNTIME);
  }, [workspaceId]);

  useEffect(() => {
    if (prevActiveRef.current && !active) {
      patch({ bridgeReady: false, selection: null });
    }
    prevActiveRef.current = active;
  }, [active, patch]);

  const probePorts = useCallback(async (): Promise<void> => {
    if (!workspaceId) return;
    const epoch = wsEpochRef.current;
    patch({ probingPorts: true });
    try {
      const res = await api.probePreviewPorts(workspaceId);
      if (epoch !== wsEpochRef.current) return;
      patch({ detectedPorts: res.ports, probingPorts: false });
    } catch (err) {
      if (epoch !== wsEpochRef.current) return;
      patch({ probingPorts: false, error: formatPreviewError(err, "探测本机端口失败") });
    }
  }, [api, patch, workspaceId]);

  useEffect(() => {
    if (!active || !workspaceId || probedWsRef.current === workspaceId) return;
    probedWsRef.current = workspaceId;
    const epoch = wsEpochRef.current;
    void probePorts();
    void api
      .listPreviewSessions(workspaceId)
      .then((sessions) => {
        if (epoch !== wsEpochRef.current || runtimeRef.current.session) return;
        const first = sessions[0];
        if (!first) return;
        patch({ session: first });
        setUrlInput(first.target_url);
      })
      .catch(() => undefined);
  }, [active, api, patch, probePorts, workspaceId]);

  const connect = useCallback(
    async (rawUrl?: string): Promise<void> => {
      if (!workspaceId || connectingRef.current) return;
      const target = normalizePreviewTargetUrl(rawUrl ?? urlInput);
      if (!target) {
        patch({ error: "请输入本地回环服务地址（例如 http://127.0.0.1:5173）" });
        return;
      }
      const epoch = wsEpochRef.current;
      connectingRef.current = true;
      setUrlInput(target);
      patch({ error: null, noteFeedback: null, connecting: true });
      const result = await replacePreviewSession(
        api,
        workspaceId,
        target,
        runtimeRef.current.session,
      );
      if (epoch !== wsEpochRef.current) {
        closeOrphanedSession(api, workspaceId, result);
        return;
      }
      connectingRef.current = false;
      if (!result.ok) {
        patch({
          ...CLEARED_SESSION_PATCH,
          connecting: false,
          error: formatPreviewError(result.err, "创建预览代理会话失败"),
        });
        return;
      }
      patch({
        ...CLEARED_SESSION_PATCH,
        session: result.session,
        connecting: false,
        reloadNonce: 0,
      });
      setRecentUrls((prev) => saveRecentPreviewUrl(prev, target));
    },
    [api, patch, urlInput, workspaceId],
  );

  const disconnect = useCallback(async (): Promise<void> => {
    const activeSession = runtimeRef.current.session;
    patch(CLEARED_SESSION_PATCH);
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
    setRuntime((prev) => {
      const nextMode = !prev.designMode;
      return nextMode
        ? { ...prev, designMode: true }
        : { ...prev, designMode: false, selection: null, noteFeedback: null };
    });
  }, []);

  const clearSelection = useCallback((): void => {
    patch({ selection: null, noteFeedback: null });
    bridge.sendClearSelection();
  }, [bridge, patch]);

  const submitDesignNote = useCallback(
    async (userNote: string): Promise<DesignNoteResponse | null> => {
      const { selection, consoleErrors } = runtimeRef.current;
      if (!workspaceId || !selection || userNote.trim().length === 0) return null;
      const epoch = wsEpochRef.current;
      patch({ savingNote: true, noteFeedback: null });
      try {
        const req = toCreateDesignNoteRequest(selection, userNote, consoleErrors);
        const res = await api.createDesignNote(workspaceId, req);
        if (epoch !== wsEpochRef.current) return null;
        patch({ savingNote: false, noteFeedback: { ok: true, text: `已写入 ${res.rel_path}` } });
        return res;
      } catch (err) {
        if (epoch !== wsEpochRef.current) return null;
        patch({
          savingNote: false,
          noteFeedback: { ok: false, text: formatPreviewError(err, "保存设计批注失败") },
        });
        return null;
      }
    },
    [api, patch, workspaceId],
  );

  return {
    ...runtime,
    iframeRef,
    urlInput,
    setUrlInput,
    recentUrls,
    viewportPreset,
    setViewportPreset,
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
