import { type RefObject, useCallback, useEffect, useRef } from "react";
import { ApiError, type HarnessApiClient } from "../services/apiClient";
import {
  type BridgeHierarchyDirection,
  type BridgeIncomingMessage,
  type BridgeOutgoingMessage,
  DESIGN_MODE_CHANNEL,
  type DesignElementSelection,
  isLoopbackHttpUrl,
  type LocalPortCandidate,
  type PreviewSessionInfo,
  parseBridgeMessage,
} from "../types/designMode";

export type PreviewApi = Pick<
  HarnessApiClient,
  | "probePreviewPorts"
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

function postToBridge(
  iframe: HTMLIFrameElement | null,
  session: PreviewSessionInfo | null,
  message: BridgeOutgoingMessage,
): void {
  if (!iframe?.contentWindow || !session) return;
  iframe.contentWindow.postMessage(message, session.proxy_origin);
}

export interface UsePreviewBridgeOptions {
  readonly iframeRef: RefObject<HTMLIFrameElement | null>;
  readonly session: PreviewSessionInfo | null;
  readonly designMode: boolean;
  readonly onBridgeReady: () => void;
  readonly onElementSelected: (selection: DesignElementSelection) => void;
  readonly onSelectionCleared: () => void;
  readonly onConsoleErrors: (errors: readonly string[]) => void;
}

function dispatchBridgeMessage(
  parsed: BridgeIncomingMessage,
  callbacks: Pick<
    UsePreviewBridgeOptions,
    "onBridgeReady" | "onElementSelected" | "onSelectionCleared" | "onConsoleErrors"
  >,
): void {
  if (parsed.type === "bridge_ready") {
    callbacks.onBridgeReady();
    return;
  }
  if (parsed.type === "selection_cleared") {
    callbacks.onSelectionCleared();
    return;
  }
  if (parsed.type === "element_selected") {
    callbacks.onElementSelected(parsed.selection);
    return;
  }
  callbacks.onConsoleErrors(parsed.errors);
}

export function usePreviewBridge(opts: UsePreviewBridgeOptions) {
  const { iframeRef, session, designMode } = opts;
  const sessionRef = useRef(session);
  sessionRef.current = session;
  const designModeRef = useRef(designMode);
  designModeRef.current = designMode;
  const callbacksRef = useRef(opts);
  callbacksRef.current = opts;

  useEffect(() => {
    if (!session) return;
    const onMessage = (event: MessageEvent): void => {
      if (event.origin !== session.proxy_origin) return;
      const parsed = parseBridgeMessage(event.data, session.session_token);
      if (parsed) dispatchBridgeMessage(parsed, callbacksRef.current);
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [session]);

  useEffect(() => {
    if (!session) return;
    postToBridge(iframeRef.current, session, {
      channel: DESIGN_MODE_CHANNEL,
      token: session.session_token,
      type: "set_mode",
      enabled: designMode,
    });
  }, [designMode, iframeRef, session]);

  const onIframeLoad = useCallback((): void => {
    const active = sessionRef.current;
    if (!active) return;
    postToBridge(iframeRef.current, active, {
      channel: DESIGN_MODE_CHANNEL,
      token: active.session_token,
      type: "set_mode",
      enabled: designModeRef.current,
    });
  }, [iframeRef]);

  const navigateHierarchy = useCallback(
    (direction: BridgeHierarchyDirection, index?: number): void => {
      const active = sessionRef.current;
      if (!active) return;
      postToBridge(iframeRef.current, active, {
        channel: DESIGN_MODE_CHANNEL,
        token: active.session_token,
        type: "navigate",
        direction,
        ...(index !== undefined ? { index } : {}),
      });
    },
    [iframeRef],
  );

  const sendClearSelection = useCallback((): void => {
    const active = sessionRef.current;
    if (!active) return;
    postToBridge(iframeRef.current, active, {
      channel: DESIGN_MODE_CHANNEL,
      token: active.session_token,
      type: "clear_selection",
    });
  }, [iframeRef]);

  return { onIframeLoad, navigateHierarchy, sendClearSelection };
}
