import { z } from "zod";
import { NonBlankStrSchema, SafeIdSchema } from "./protocol";

export const DESIGN_MODE_CHANNEL = "agent-harness-design-mode" as const;
export const MAX_DESIGN_VIEWPORT_DIM = 16384;
export const MAX_DESIGN_BOUNDING_COORD = 100_000;
export const MAX_DESIGN_USER_NOTE_LEN = 8000;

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

export const CdpCaptureStatusSchema = z.enum(["skipped", "captured", "unavailable", "failed"]);
export type CdpCaptureStatus = z.infer<typeof CdpCaptureStatusSchema>;

export const CdpStatusResponseSchema = z
  .object({
    available: z.boolean(),
    browser_name: z.string().nullable(),
    executable_path: z.string().nullable(),
  })
  .readonly();
export type CdpStatusResponse = z.infer<typeof CdpStatusResponseSchema>;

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
    session_id: SafeIdSchema.nullish(),
    include_screenshot: z.boolean().optional(),
    include_cdp_logs: z.boolean().optional(),
    scroll_x: z.number().finite().optional(),
    scroll_y: z.number().finite().optional(),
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
    screenshot_rel_path: z.string().nullable(),
    cdp_console_errors: z.array(z.string()).readonly(),
    cdp_network_errors: z.array(z.string()).readonly(),
    capture_status: CdpCaptureStatusSchema,
    capture_warning: z.string().nullable(),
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
    scrollX: z.number().finite().optional(),
    scrollY: z.number().finite().optional(),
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
