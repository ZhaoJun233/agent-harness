import { z } from "zod";
import { NonBlankStrSchema } from "./protocol";

export const DESIGN_MODE_CHANNEL = "agent-harness-design-mode" as const;

export const CreatePreviewSessionRequestSchema = z
  .object({ target_url: NonBlankStrSchema })
  .readonly();
export type CreatePreviewSessionRequest = z.infer<typeof CreatePreviewSessionRequestSchema>;

export const PreviewSessionInfoSchema = z
  .object({
    session_id: z.string(),
    workspace_id: z.string(),
    target_url: z.string(),
    proxy_origin: z.string(),
    proxy_url: z.string(),
    session_token: z.string(),
    created_at: z.string(),
  })
  .readonly();
export type PreviewSessionInfo = z.infer<typeof PreviewSessionInfoSchema>;
export const PreviewSessionListResponseSchema = z.array(PreviewSessionInfoSchema).readonly();

export const ClosePreviewSessionResponseSchema = z
  .object({ session_id: z.string(), closed: z.boolean() })
  .readonly();
export type ClosePreviewSessionResponse = z.infer<typeof ClosePreviewSessionResponseSchema>;

export const LocalPortCandidateSchema = z
  .object({ port: z.number().int().positive(), url: z.string(), label: z.string() })
  .readonly();
export type LocalPortCandidate = z.infer<typeof LocalPortCandidateSchema>;

export const PreviewPortsResponseSchema = z
  .object({ ports: z.array(LocalPortCandidateSchema).readonly() })
  .readonly();
export type PreviewPortsResponse = z.infer<typeof PreviewPortsResponseSchema>;

export const DesignViewportSchema = z
  .object({ width: z.number().int().nonnegative(), height: z.number().int().nonnegative() })
  .readonly();
export type DesignViewport = z.infer<typeof DesignViewportSchema>;

export const DesignBoundingRectSchema = z
  .object({ x: z.number(), y: z.number(), width: z.number(), height: z.number() })
  .readonly();
export type DesignBoundingRect = z.infer<typeof DesignBoundingRectSchema>;

export const DesignSourceHintSchema = z
  .object({
    file_name: z.string(),
    line_number: z.number().int().nullable(),
    column_number: z.number().int().nullable(),
    component_name: z.string().nullable(),
  })
  .readonly();
export type DesignSourceHint = z.infer<typeof DesignSourceHintSchema>;

export const CreateDesignNoteRequestSchema = z
  .object({
    page_url: NonBlankStrSchema,
    viewport: DesignViewportSchema,
    selector: NonBlankStrSchema,
    outer_html: z.string(),
    computed_styles: z.record(z.string(), z.string()),
    bounding_rect: DesignBoundingRectSchema,
    text_summary: z.string(),
    source_hint: DesignSourceHintSchema.nullable(),
    console_errors: z.array(z.string()).readonly(),
    user_note: NonBlankStrSchema,
  })
  .readonly();
export type CreateDesignNoteRequest = z.infer<typeof CreateDesignNoteRequestSchema>;

export const DesignNoteResponseSchema = z
  .object({
    note_id: z.string(),
    rel_path: z.string(),
    terminal_prompt: z.string(),
    task_title: z.string(),
    task_prompt: z.string(),
  })
  .readonly();
export type DesignNoteResponse = z.infer<typeof DesignNoteResponseSchema>;

export const DesignElementSourceHintSchema = z
  .object({
    fileName: z.string(),
    lineNumber: z.number().int().nullable(),
    columnNumber: z.number().int().nullable(),
    componentName: z.string().nullable(),
  })
  .readonly();

export const DesignElementSelectionSchema = z
  .object({
    pageUrl: NonBlankStrSchema,
    viewport: DesignViewportSchema,
    selector: NonBlankStrSchema,
    tagName: z.string(),
    outerHtml: z.string(),
    computedStyles: z.record(z.string(), z.string()),
    boundingRect: DesignBoundingRectSchema,
    textSummary: z.string(),
    sourceHint: DesignElementSourceHintSchema.nullable(),
    breadcrumbs: z.array(z.string()).readonly(),
    hasParent: z.boolean(),
    hasChild: z.boolean(),
    consoleErrors: z.array(z.string()).readonly(),
  })
  .readonly();
export type DesignElementSelection = z.infer<typeof DesignElementSelectionSchema>;

export type BridgeIncomingMessage =
  | { readonly type: "bridge_ready" }
  | { readonly type: "element_selected"; readonly selection: DesignElementSelection }
  | { readonly type: "selection_cleared" }
  | { readonly type: "console_errors"; readonly errors: readonly string[] };

export type BridgeHierarchyDirection = "parent" | "child" | "index";

export type BridgeOutgoingMessage =
  | {
      readonly channel: typeof DESIGN_MODE_CHANNEL;
      readonly token: string;
      readonly type: "set_mode";
      readonly enabled: boolean;
    }
  | {
      readonly channel: typeof DESIGN_MODE_CHANNEL;
      readonly token: string;
      readonly type: "navigate";
      readonly direction: BridgeHierarchyDirection;
      readonly index?: number;
    }
  | {
      readonly channel: typeof DESIGN_MODE_CHANNEL;
      readonly token: string;
      readonly type: "clear_selection";
    };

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

export function toCreateDesignNoteRequest(
  selection: DesignElementSelection,
  userNote: string,
  extraConsoleErrors: readonly string[] = [],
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
  };
}
