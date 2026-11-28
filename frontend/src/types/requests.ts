import { z } from "zod";
import {
  AgentSlotStateSchema,
  ApprovalRequestSchema,
  type CliPresetId,
  CliPresetIdSchema,
  CliPresetStatusSchema,
  DiffFileStatSchema,
  DirectoryEntrySchema,
  NonBlankStrSchema,
  SafeIdSchema,
  type TaskSpec,
  TaskSpecSchema,
  WorkspaceInfoSchema,
} from "./protocol";

export type TaskFormMode =
  | { readonly kind: "create" }
  | { readonly kind: "retry"; readonly task: TaskSpec };

function validateCustomCmdRule(
  presetId: CliPresetId | undefined,
  customCmd: string | null | undefined,
  ctx: z.RefinementCtx,
  defaultPreset: CliPresetId = "shell",
): void {
  const effectivePreset = presetId ?? defaultPreset;
  const hasCustom = Boolean(customCmd && customCmd.trim().length > 0);
  if (effectivePreset === "custom" && !hasCustom) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["custom_cmd"],
      message: "custom_cmd is required when preset_id is 'custom'",
    });
  }
  if (effectivePreset !== "custom" && hasCustom) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["custom_cmd"],
      message: "custom_cmd is only allowed when preset_id is 'custom'",
    });
  }
}

export const HealthResponseSchema = z
  .object({
    status: z.literal("ok"),
    app: z.literal("agent-harness"),
    workspace: WorkspaceInfoSchema,
    active_agents: z.number().int().nonnegative(),
    parent_pid: z.number().int().nullable(),
  })
  .readonly();
export type HealthResponse = z.infer<typeof HealthResponseSchema>;

export const DirectoryBrowseResponseSchema = z
  .object({
    current_path: z.string(),
    parent_path: z.string().nullable(),
    drives: z.array(z.string()).readonly(),
    entries: z.array(DirectoryEntrySchema).readonly(),
  })
  .readonly();
export type DirectoryBrowseResponse = z.infer<typeof DirectoryBrowseResponseSchema>;

export const SwitchWorkspaceRequestSchema = z
  .object({
    repo_root: NonBlankStrSchema,
  })
  .readonly();
export type SwitchWorkspaceRequest = z.infer<typeof SwitchWorkspaceRequestSchema>;

export const CreateTaskRequestSchema = z
  .object({
    title: NonBlankStrSchema,
    prompt: NonBlankStrSchema,
    verify_cmd: z.string().nullish(),
    depends_on: z.array(SafeIdSchema).readonly().optional(),
  })
  .readonly();
export type CreateTaskRequest = z.infer<typeof CreateTaskRequestSchema>;

export const RetryTaskRequestSchema = z
  .object({
    prompt: NonBlankStrSchema.nullish(),
    verify_cmd: z.string().nullish(),
  })
  .readonly();
export type RetryTaskRequest = z.infer<typeof RetryTaskRequestSchema>;

export const DeleteTaskResponseSchema = z
  .object({
    task_id: z.string(),
    deleted: z.boolean(),
  })
  .readonly();
export type DeleteTaskResponse = z.infer<typeof DeleteTaskResponseSchema>;

export const TaskLogResponseSchema = z
  .object({
    task_id: z.string(),
    log: z.string(),
  })
  .readonly();
export type TaskLogResponse = z.infer<typeof TaskLogResponseSchema>;

export const AgentsSnapshotResponseSchema = z
  .object({
    orchestrator_running: z.boolean(),
    auto_fix_enabled: z.boolean(),
    agents: z.array(AgentSlotStateSchema).readonly(),
  })
  .readonly();
export type AgentsSnapshotResponse = z.infer<typeof AgentsSnapshotResponseSchema>;

export const StartAgentRequestSchema = z
  .object({
    preset_id: CliPresetIdSchema.optional(),
    custom_cmd: z.string().nullish(),
    use_worktree: z.boolean().optional(),
    verify_cmd: z.string().nullish(),
  })
  .superRefine((data, ctx) => {
    validateCustomCmdRule(data.preset_id, data.custom_cmd, ctx);
  })
  .readonly();
export type StartAgentRequest = z.infer<typeof StartAgentRequestSchema>;

export const KillAgentResponseSchema = z
  .object({
    agent_id: z.string(),
    killed: z.boolean(),
  })
  .readonly();
export type KillAgentResponse = z.infer<typeof KillAgentResponseSchema>;

export const StartOrchestratorRequestSchema = z
  .object({
    agent_ids: z.array(SafeIdSchema).min(1).max(4).readonly().optional(),
    preset_id: CliPresetIdSchema.optional(),
    custom_cmd: z.string().nullish(),
    auto_fix: z.boolean().optional(),
    task_timeout_sec: z.number().positive().max(86400).optional(),
    verify_timeout_sec: z.number().positive().max(86400).optional(),
  })
  .superRefine((data, ctx) => {
    validateCustomCmdRule(data.preset_id, data.custom_cmd, ctx, "claude");
    if ((data.preset_id ?? "claude") === "shell") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["preset_id"],
        message: "Interactive 'shell' preset is for manual terminals only",
      });
    }
    if (data.agent_ids && new Set(data.agent_ids).size !== data.agent_ids.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["agent_ids"],
        message: "agent_ids must contain unique slot identifiers",
      });
    }
  })
  .readonly();
export type StartOrchestratorRequest = z.infer<typeof StartOrchestratorRequestSchema>;

export const OrchestratorStateResponseSchema = z
  .object({
    orchestrator_running: z.boolean(),
    auto_fix_enabled: z.boolean(),
    active_agent_ids: z.array(z.string()).readonly(),
  })
  .readonly();
export type OrchestratorStateResponse = z.infer<typeof OrchestratorStateResponseSchema>;

export const WorktreeDiffResponseSchema = z
  .object({
    worktree_id: z.string(),
    base_commit: z.string().nullable(),
    diff: z.string(),
    files: z.array(DiffFileStatSchema).readonly(),
  })
  .readonly();
export type WorktreeDiffResponse = z.infer<typeof WorktreeDiffResponseSchema>;

export const RemoveWorktreeResponseSchema = z
  .object({
    worktree_id: z.string(),
    removed: z.boolean(),
  })
  .readonly();
export type RemoveWorktreeResponse = z.infer<typeof RemoveWorktreeResponseSchema>;

export const ResolveApprovalRequestSchema = z
  .object({
    approved: z.boolean(),
    allow_task_similar: z.boolean().optional(),
  })
  .readonly();
export type ResolveApprovalRequest = z.infer<typeof ResolveApprovalRequestSchema>;

export const TaskListResponseSchema = z.array(TaskSpecSchema).readonly();
export const PresetListResponseSchema = z.array(CliPresetStatusSchema).readonly();
export const ApprovalListResponseSchema = z.array(ApprovalRequestSchema).readonly();

export const WorkspaceFileEntrySchema = z
  .object({
    name: z.string(),
    rel_path: z.string(),
    is_dir: z.boolean(),
    size: z.number().int().nonnegative(),
    is_sensitive: z.boolean(),
    is_ignored: z.boolean(),
  })
  .readonly();
export type WorkspaceFileEntry = z.infer<typeof WorkspaceFileEntrySchema>;

export const WorkspaceFilesResponseSchema = z
  .object({
    root_label: z.string(),
    worktree_id: z.string().nullable(),
    current_rel_path: z.string(),
    entries: z.array(WorkspaceFileEntrySchema).readonly(),
  })
  .readonly();
export type WorkspaceFilesResponse = z.infer<typeof WorkspaceFilesResponseSchema>;

export const WorkspaceFilePreviewResponseSchema = z
  .object({
    rel_path: z.string(),
    worktree_id: z.string().nullable(),
    size: z.number().int().nonnegative(),
    line_count: z.number().int().nonnegative(),
    is_binary: z.boolean(),
    redacted: z.boolean(),
    truncated: z.boolean(),
    language_hint: z.string(),
    content: z.string().nullable(),
  })
  .readonly();
export type WorkspaceFilePreviewResponse = z.infer<typeof WorkspaceFilePreviewResponseSchema>;
