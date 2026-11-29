import { type RefObject, useCallback, useEffect, useRef } from "react";
import {
  type BridgeHierarchyDirection,
  type BridgeIncomingMessage,
  type BridgeOutgoingMessage,
  DESIGN_MODE_CHANNEL,
  type DesignElementSelection,
  type PreviewSessionInfo,
  parseBridgeMessage,
} from "../types/designMode";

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
  readonly onNavigationReset?: () => void;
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
      const iframeWin = iframeRef.current?.contentWindow ?? null;
      if (!iframeWin || event.origin !== session.proxy_origin || event.source !== iframeWin) {
        return;
      }
      const parsed = parseBridgeMessage(event.data, session.session_token);
      if (parsed) dispatchBridgeMessage(parsed, callbacksRef.current);
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [iframeRef, session]);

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
    callbacksRef.current.onNavigationReset?.();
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
