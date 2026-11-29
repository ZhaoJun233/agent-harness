import { z } from "zod";
import {
  type BridgeIncomingMessage,
  type CreateDesignNoteRequest,
  DESIGN_MODE_CHANNEL,
  type DesignElementSelection,
  DesignElementSelectionSchema,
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

export type PreviewViewportPreset = "desktop" | "tablet" | "mobile";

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

export function toCreateDesignNoteRequest(
  selection: DesignElementSelection,
  userNote: string,
  extraConsoleErrors: readonly string[] = [],
  captureOptions?: DesignNoteCaptureOptions,
): CreateDesignNoteRequest {
  return {
    page_url: selection.pageUrl,
    viewport: {
      width: Math.max(0, Math.round(selection.viewport.width)),
      height: Math.max(0, Math.round(selection.viewport.height)),
    },
    selector: selection.selector,
    outer_html: selection.outerHtml,
    computed_styles: { ...selection.computedStyles },
    bounding_rect: { ...selection.boundingRect },
    text_summary: selection.textSummary,
    source_hint: selection.sourceHint
      ? {
          file_name: selection.sourceHint.fileName,
          line_number: selection.sourceHint.lineNumber,
          column_number: selection.sourceHint.columnNumber,
          component_name: selection.sourceHint.componentName,
        }
      : null,
    console_errors: mergeConsoleErrors(selection.consoleErrors, extraConsoleErrors),
    user_note: userNote.trim(),
    ...(captureOptions?.sessionId !== undefined ? { session_id: captureOptions.sessionId } : {}),
    ...(captureOptions?.includeScreenshot !== undefined
      ? { include_screenshot: captureOptions.includeScreenshot }
      : {}),
    ...(captureOptions?.includeCdpLogs !== undefined
      ? { include_cdp_logs: captureOptions.includeCdpLogs }
      : {}),
  };
}
