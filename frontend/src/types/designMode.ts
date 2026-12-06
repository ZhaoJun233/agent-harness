import { z } from "zod";
import {
  type BridgeIncomingMessage,
  type CreateDesignNoteRequest,
  DESIGN_MODE_CHANNEL,
  type DesignElementSelection,
  DesignElementSelectionSchema,
  MAX_DESIGN_BOUNDING_COORD,
  MAX_DESIGN_USER_NOTE_LEN,
  MAX_DESIGN_VIEWPORT_DIM,
} from "./designModeSchemas";

export * from "./designModeSchemas";

const ConsoleErrorsListSchema = z.array(z.string()).readonly();

function asBridgeRecord(raw: unknown, expectedToken: string): Record<string, unknown> | null {
  if (!expectedToken || typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const msg = raw as Record<string, unknown>;
  return msg.channel === DESIGN_MODE_CHANNEL && msg.token === expectedToken ? msg : null;
}

export function parseBridgeMessage(
  raw: unknown,
  expectedToken: string,
): BridgeIncomingMessage | null {
  const msg = asBridgeRecord(raw, expectedToken);
  if (!msg) return null;
  if (msg.type === "bridge_ready") return { type: "bridge_ready" };
  if (msg.type === "selection_cleared") return { type: "selection_cleared" };
  if (msg.type === "element_selected") {
    const parsed = DesignElementSelectionSchema.safeParse(msg.selection ?? msg.payload ?? msg);
    return parsed.success ? { type: "element_selected", selection: parsed.data } : null;
  }
  if (msg.type === "console_errors") {
    const parsed = ConsoleErrorsListSchema.safeParse(msg.errors ?? msg.consoleErrors);
    return parsed.success ? { type: "console_errors", errors: parsed.data } : null;
  }
  return null;
}

export type PreviewViewportPreset = "desktop" | "tablet" | "mobile" | "free";

export interface PreviewViewportPresetMeta {
  readonly id: PreviewViewportPreset;
  readonly label: string;
  readonly width: number | null;
  readonly height: number | null;
}

export const PREVIEW_VIEWPORT_PRESETS: readonly PreviewViewportPresetMeta[] = [
  { id: "desktop", label: "桌面", width: null, height: null },
  { id: "tablet", label: "平板", width: 768, height: 1024 },
  { id: "mobile", label: "手机", width: 390, height: 844 },
  { id: "free", label: "自由", width: 1024, height: 720 },
];

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

export function isLoopbackHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw.trim());
    return parsed.protocol === "http:" && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

export function normalizePreviewTargetUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) return trimmed;
  if (/^(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/|$)/i.test(trimmed)) {
    return `http://${trimmed}`;
  }
  return trimmed;
}

export function mergeConsoleErrors(
  primary: readonly string[],
  extra: readonly string[] = [],
): readonly string[] {
  const unique = new Set<string>();
  for (const item of [...primary, ...extra]) {
    if (item.trim().length > 0) unique.add(item);
    if (unique.size >= 20) break;
  }
  return Array.from(unique);
}

export interface DesignNoteCaptureOptions {
  readonly sessionId?: string | null;
  readonly includeScreenshot?: boolean;
  readonly includeCdpLogs?: boolean;
}

function clampFinite(value: number, min: number, max: number, fallback = 0): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

function sanitizeComputedStyles(raw: Readonly<Record<string, string>>): Record<string, string> {
  const out: Record<string, string> = {};
  let count = 0;
  for (const [k, v] of Object.entries(raw)) {
    if (count >= 40) break;
    const key = k.slice(0, 64);
    if (!key) continue;
    out[key] = v.slice(0, 512);
    count += 1;
  }
  return out;
}

export function toCreateDesignNoteRequest(
  selection: DesignElementSelection,
  userNote: string,
  extraConsoleErrors: readonly string[] = [],
  captureOptions?: DesignNoteCaptureOptions,
): CreateDesignNoteRequest {
  const scrollX =
    selection.scrollX !== undefined
      ? clampFinite(selection.scrollX, 0, MAX_DESIGN_BOUNDING_COORD, 0)
      : undefined;
  const scrollY =
    selection.scrollY !== undefined
      ? clampFinite(selection.scrollY, 0, MAX_DESIGN_BOUNDING_COORD, 0)
      : undefined;
  return {
    page_url: selection.pageUrl.slice(0, 2048),
    viewport: {
      width: Math.round(clampFinite(selection.viewport.width, 1, MAX_DESIGN_VIEWPORT_DIM, 1)),
      height: Math.round(clampFinite(selection.viewport.height, 1, MAX_DESIGN_VIEWPORT_DIM, 1)),
    },
    selector: selection.selector.slice(0, 2048),
    outer_html: selection.outerHtml.slice(0, 8192),
    computed_styles: sanitizeComputedStyles(selection.computedStyles),
    bounding_rect: {
      x: clampFinite(
        selection.boundingRect.x,
        -MAX_DESIGN_BOUNDING_COORD,
        MAX_DESIGN_BOUNDING_COORD,
      ),
      y: clampFinite(
        selection.boundingRect.y,
        -MAX_DESIGN_BOUNDING_COORD,
        MAX_DESIGN_BOUNDING_COORD,
      ),
      width: clampFinite(selection.boundingRect.width, 0, MAX_DESIGN_BOUNDING_COORD),
      height: clampFinite(selection.boundingRect.height, 0, MAX_DESIGN_BOUNDING_COORD),
    },
    text_summary: selection.textSummary.slice(0, 2000),
    source_hint: selection.sourceHint
      ? {
          file_name: selection.sourceHint.fileName.slice(0, 1024),
          line_number: selection.sourceHint.lineNumber,
          column_number: selection.sourceHint.columnNumber,
          component_name: selection.sourceHint.componentName?.slice(0, 256) ?? null,
        }
      : null,
    console_errors: mergeConsoleErrors(selection.consoleErrors, extraConsoleErrors).map((item) =>
      item.slice(0, 1024),
    ),
    user_note: userNote.trim().slice(0, MAX_DESIGN_USER_NOTE_LEN),
    ...(scrollX !== undefined ? { scroll_x: scrollX } : {}),
    ...(scrollY !== undefined ? { scroll_y: scrollY } : {}),
    ...(captureOptions?.sessionId !== undefined ? { session_id: captureOptions.sessionId } : {}),
    ...(captureOptions?.includeScreenshot !== undefined
      ? { include_screenshot: captureOptions.includeScreenshot }
      : {}),
    ...(captureOptions?.includeCdpLogs !== undefined
      ? { include_cdp_logs: captureOptions.includeCdpLogs }
      : {}),
  };
}
