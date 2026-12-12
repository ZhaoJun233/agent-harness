import type { LockbayApiClient } from "../services/apiClient";
import {
  type CdpStatusResponse,
  type DesignElementSelection,
  isLoopbackHttpUrl,
  type LocalPortCandidate,
  type PreviewSessionInfo,
} from "../types/designMode";
import { readMigratedStorageItem } from "./storageMigration";

export type PreviewApi = Pick<
  LockbayApiClient,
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

export interface PreviewSessionRefs {
  wsEpoch: number;
  opSeq: number;
  prevWsId: string | null;
  prevActive: boolean;
  probedWs: string | null;
  connecting: boolean;
  savingNote: boolean;
}

export function createPreviewSessionRefs(
  workspaceId: string | null,
  active: boolean,
): PreviewSessionRefs {
  return {
    wsEpoch: 0,
    opSeq: 0,
    prevWsId: workspaceId,
    prevActive: active,
    probedWs: null,
    connecting: false,
    savingNote: false,
  };
}

export function resetPreviewRefsForWorkspace(
  refs: PreviewSessionRefs,
  workspaceId: string | null,
): void {
  refs.prevWsId = workspaceId;
  refs.wsEpoch += 1;
  refs.opSeq += 1;
  refs.probedWs = null;
  refs.connecting = false;
  refs.savingNote = false;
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

export const RECENT_URLS_KEY = "lockbay.previewUrls.v1";
export const LEGACY_RECENT_URLS_KEY = "ah.previewUrls.v1";
const MAX_RECENT_URLS = 6;

export function readRecentPreviewUrls(): readonly string[] {
  try {
    const storage = typeof window !== "undefined" ? window.localStorage : null;
    const raw = readMigratedStorageItem(storage, RECENT_URLS_KEY, LEGACY_RECENT_URLS_KEY);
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
