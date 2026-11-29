import { ApiError, type HarnessApiClient } from "../services/apiClient";
import {
  type CdpStatusResponse,
  type DesignElementSelection,
  type DesignNoteResponse,
  isLoopbackHttpUrl,
  type LocalPortCandidate,
  type PreviewSessionInfo,
  toCreateDesignNoteRequest,
} from "../types/designMode";

export type PreviewApi = Pick<
  HarnessApiClient,
  | "probePreviewPorts"
  | "getPreviewCdpStatus"
  | "listPreviewSessions"
  | "createPreviewSession"
  | "closePreviewSession"
  | "createDesignNote"
>;

export interface PreviewFeedback {
  readonly ok: boolean;
  readonly text: string;
}

export interface PreviewRuntimeState {
  readonly detectedPorts: readonly LocalPortCandidate[];
  readonly probingPorts: boolean;
  readonly cdpStatus: CdpStatusResponse | null;
  readonly session: PreviewSessionInfo | null;
  readonly connecting: boolean;
  readonly error: string | null;
  readonly reloadNonce: number;
  readonly designMode: boolean;
  readonly bridgeReady: boolean;
  readonly selection: DesignElementSelection | null;
  readonly consoleErrors: readonly string[];
  readonly savingNote: boolean;
  readonly noteFeedback: PreviewFeedback | null;
}

export const INITIAL_PREVIEW_RUNTIME: PreviewRuntimeState = {
  detectedPorts: [],
  probingPorts: false,
  cdpStatus: null,
  session: null,
  connecting: false,
  error: null,
  reloadNonce: 0,
  designMode: false,
  bridgeReady: false,
  selection: null,
  consoleErrors: [],
  savingNote: false,
  noteFeedback: null,
};

export const CLEARED_SESSION_PATCH: Partial<PreviewRuntimeState> = {
  session: null,
  bridgeReady: false,
  selection: null,
  consoleErrors: [],
  noteFeedback: null,
  error: null,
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

const RECENT_URLS_KEY = "ah.previewUrls.v1";
const MAX_RECENT_URLS = 6;

export function readRecentPreviewUrls(): readonly string[] {
  try {
    const raw = window.localStorage.getItem(RECENT_URLS_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const valid = parsed.filter(
      (item): item is string => typeof item === "string" && isLoopbackHttpUrl(item),
    );
    return Array.from(new Set(valid)).slice(0, MAX_RECENT_URLS);
  } catch {
    return [];
  }
}

export function saveRecentPreviewUrl(prev: readonly string[], url: string): readonly string[] {
  if (!isLoopbackHttpUrl(url)) return prev;
  const next = [url, ...prev.filter((item) => item !== url)].slice(0, MAX_RECENT_URLS);
  try {
    window.localStorage.setItem(RECENT_URLS_KEY, JSON.stringify(next));
  } catch {
    // 忽略受限存储异常
  }
  return next;
}

export function formatPreviewError(err: unknown, fallback: string): string {
  return err instanceof ApiError ? err.message : fallback;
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

export function hydrateWorkspacePreview(opts: {
  readonly api: PreviewApi;
  readonly workspaceId: string;
  readonly isStale: () => boolean;
  readonly hasSession: () => boolean;
  readonly onCdpStatus: (status: CdpStatusResponse) => void;
  readonly onRestoreSession: (session: PreviewSessionInfo) => void;
}): void {
  const { api, workspaceId, isStale, hasSession, onCdpStatus, onRestoreSession } = opts;
  void api
    .getPreviewCdpStatus(workspaceId)
    .then((status) => {
      if (!isStale()) onCdpStatus(status);
    })
    .catch(() => undefined);
  void api
    .listPreviewSessions(workspaceId)
    .then((sessions) => {
      if (isStale() || hasSession()) return;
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
