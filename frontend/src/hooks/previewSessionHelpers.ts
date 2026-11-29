import { ApiError } from "../services/apiClient";
import {
  type CdpStatusResponse,
  type DesignNoteResponse,
  type PreviewSessionInfo,
  toCreateDesignNoteRequest,
} from "../types/designMode";
import {
  CLEARED_SESSION_PATCH,
  createPreviewSessionRefs,
  INITIAL_PREVIEW_RUNTIME,
  type PreviewApi,
  type PreviewFeedback,
  type PreviewRuntimeState,
  type PreviewSessionRefs,
  readRecentPreviewUrls,
  resetPreviewRefsForWorkspace,
  saveRecentPreviewUrl,
} from "./previewSessionState";

export {
  CLEARED_SESSION_PATCH,
  createPreviewSessionRefs,
  INITIAL_PREVIEW_RUNTIME,
  type PreviewApi,
  type PreviewFeedback,
  type PreviewRuntimeState,
  type PreviewSessionRefs,
  readRecentPreviewUrls,
  resetPreviewRefsForWorkspace,
  saveRecentPreviewUrl,
};

export type ReplaceSessionResult =
  | { readonly ok: true; readonly session: PreviewSessionInfo }
  | { readonly ok: false; readonly err: unknown };

export async function replacePreviewSession(
  api: PreviewApi,
  workspaceId: string,
  targetUrl: string,
  prevSession: PreviewSessionInfo | null,
): Promise<ReplaceSessionResult> {
  if (prevSession) {
    await api.closePreviewSession(workspaceId, prevSession.session_id).catch(() => undefined);
  }
  try {
    return { ok: true, session: await api.createPreviewSession(workspaceId, targetUrl) };
  } catch (err) {
    return { ok: false, err };
  }
}

export function closeOrphanedSession(
  api: PreviewApi,
  workspaceId: string,
  result: ReplaceSessionResult,
): void {
  if (!result.ok) return;
  void api.closePreviewSession(workspaceId, result.session.session_id).catch(() => undefined);
}

export function formatPreviewError(err: unknown, fallback: string): string {
  return err instanceof ApiError ? err.message : fallback;
}

export function buildConnectOutcomePatch(
  result: ReplaceSessionResult,
): Partial<PreviewRuntimeState> {
  return result.ok
    ? { ...CLEARED_SESSION_PATCH, session: result.session, connecting: false, reloadNonce: 0 }
    : {
        ...CLEARED_SESSION_PATCH,
        connecting: false,
        error: formatPreviewError(result.err, "创建预览代理会话失败"),
      };
}

export function formatDesignNoteFeedback(res: DesignNoteResponse): PreviewFeedback {
  if (res.capture_status === "captured" && res.screenshot_rel_path) {
    return { ok: true, text: `已保存批注与元素截图 (${res.screenshot_rel_path})` };
  }
  if (res.capture_status === "unavailable" || res.capture_status === "failed") {
    return {
      ok: true,
      text: `已保存纯文本批注（CDP 降级：${res.capture_warning ?? res.capture_status}）`,
    };
  }
  return { ok: true, text: `已保存设计批注：${res.rel_path}` };
}

export async function runProbePortsAndCdp(opts: {
  readonly api: PreviewApi;
  readonly workspaceId: string;
  readonly needCdp: boolean;
  readonly isStale: () => boolean;
  readonly onCdpStatus: (status: CdpStatusResponse) => void;
  readonly onResult: (patch: Partial<PreviewRuntimeState>) => void;
}): Promise<void> {
  const { api, workspaceId, needCdp, isStale, onCdpStatus, onResult } = opts;
  onResult({ probingPorts: true });
  if (needCdp) {
    void api
      .getPreviewCdpStatus(workspaceId)
      .then((status) => {
        if (!isStale()) onCdpStatus(status);
      })
      .catch(() => undefined);
  }
  try {
    const res = await api.probePreviewPorts(workspaceId);
    if (!isStale()) onResult({ detectedPorts: res.ports, probingPorts: false });
  } catch (err) {
    if (!isStale()) {
      onResult({ probingPorts: false, error: formatPreviewError(err, "探测本机端口失败") });
    }
  }
}

export function hydrateWorkspacePreview(opts: {
  readonly api: PreviewApi;
  readonly workspaceId: string;
  readonly isWorkspaceStale: () => boolean;
  readonly isSessionOpStale: () => boolean;
  readonly hasSession: () => boolean;
  readonly onCdpStatus: (status: CdpStatusResponse) => void;
  readonly onCdpError: () => void;
  readonly onRestoreSession: (session: PreviewSessionInfo) => void;
  readonly onPortsPatch: (patch: Partial<PreviewRuntimeState>) => void;
}): void {
  const {
    api,
    workspaceId,
    isWorkspaceStale,
    isSessionOpStale,
    hasSession,
    onCdpStatus,
    onCdpError,
    onRestoreSession,
    onPortsPatch,
  } = opts;
  void runProbePortsAndCdp({
    api,
    workspaceId,
    needCdp: false,
    isStale: isWorkspaceStale,
    onCdpStatus,
    onResult: onPortsPatch,
  });
  void api
    .getPreviewCdpStatus(workspaceId)
    .then((status) => {
      if (!isWorkspaceStale()) onCdpStatus(status);
    })
    .catch(() => {
      if (!isWorkspaceStale()) onCdpError();
    });
  void api
    .listPreviewSessions(workspaceId)
    .then((sessions) => {
      if (isWorkspaceStale() || isSessionOpStale() || hasSession()) return;
      const first = sessions[0];
      if (first) onRestoreSession(first);
    })
    .catch(() => undefined);
}

export type SubmitNoteResult =
  | { readonly ok: true; readonly response: DesignNoteResponse; readonly feedback: PreviewFeedback }
  | { readonly ok: false; readonly feedback: PreviewFeedback };

export async function runCreateDesignNote(opts: {
  readonly api: PreviewApi;
  readonly workspaceId: string;
  readonly runtime: PreviewRuntimeState;
  readonly userNote: string;
  readonly captureWithCdp: boolean;
}): Promise<SubmitNoteResult> {
  const { api, workspaceId, runtime, userNote, captureWithCdp } = opts;
  if (!runtime.selection) {
    return { ok: false, feedback: { ok: false, text: "保存设计批注失败" } };
  }
  try {
    const req = toCreateDesignNoteRequest(runtime.selection, userNote, runtime.consoleErrors, {
      sessionId: runtime.session?.session_id ?? null,
      includeScreenshot: captureWithCdp,
      includeCdpLogs: captureWithCdp,
    });
    const response = await api.createDesignNote(workspaceId, req);
    return { ok: true, response, feedback: formatDesignNoteFeedback(response) };
  } catch (err) {
    return {
      ok: false,
      feedback: { ok: false, text: formatPreviewError(err, "保存设计批注失败") },
    };
  }
}
