import { z } from "zod";
import {
  AgentSlotStateSchema,
  ApprovalRequestSchema,
  CliPresetIdSchema,
  CliPresetStatusSchema,
  DiffFileStatSchema,
  DirectoryEntrySchema,
  TaskSpecSchema,
  WorkspaceInfoSchema,
} from "./protocol";

export const HealthResponseSchema = z
  .object({
    status: z.literal("ok"),
    app: z.literal("agent-harness"),
    workspace: WorkspaceInfoSchema,
    active_agents: z.number().int().nonnegative(),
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
    repo_root: z.string().min(1),
  })
  .readonly();
export type SwitchWorkspaceRequest = z.infer<typeof SwitchWorkspaceRequestSchema>;

export const CreateTaskRequestSchema = z
  .object({
    title: z.string().min(1),
    prompt: z.string().min(1),
    verify_cmd: z.string().nullish(),
    depends_on: z.array(z.string()).readonly().optional(),
  })
  .readonly();
export type CreateTaskRequest = z.infer<typeof CreateTaskRequestSchema>;

export const RetryTaskRequestSchema = z
  .object({
    prompt: z.string().min(1).nullish(),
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
    agent_ids: z.array(z.string()).min(1).max(4).readonly().optional(),
    preset_id: CliPresetIdSchema.optional(),
    custom_cmd: z.string().nullish(),
    auto_fix: z.boolean().optional(),
    task_timeout_sec: z.number().positive().max(86400).optional(),
    verify_timeout_sec: z.number().positive().max(86400).optional(),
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
