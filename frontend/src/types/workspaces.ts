import { z } from "zod";
import type { AgentSlotState, ApprovalRequest, TaskSpec } from "./protocol";

const NonBlankWorkspacePathSchema = z
  .string()
  .min(1)
  .refine((value) => value.trim().length > 0, "Value must not be empty or whitespace-only");

const MetadataCounter = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const MetadataVersion = z
  .object({
    instance: z.string().regex(/^[0-9a-f]{32}$/),
    mount: MetadataCounter,
    sequence: MetadataCounter,
  })
  .readonly()
  .nullish();

export const WorkspaceInfoSchema = z
  .object({
    workspace_id: z.string(),
    repo_root: z.string(),
    branch: z.string().nullable(),
    head_commit: z.string().nullable(),
    is_git_repo: z.boolean(),
    metadata_version: MetadataVersion,
    recent_workspaces: z.array(z.string()).readonly(),
  })
  .readonly();
export type WorkspaceInfo = z.infer<typeof WorkspaceInfoSchema>;

export const WorkspaceSummarySchema = z
  .object({
    workspace_id: z.string(),
    repo_root: z.string(),
    branch: z.string().nullable(),
    head_commit: z.string().nullable(),
    is_git_repo: z.boolean(),
    metadata_version: MetadataVersion,
    active_agents: z.number().int().nonnegative(),
    orchestrator_running: z.boolean(),
    pending_approvals: z.number().int().nonnegative(),
  })
  .readonly();
export type WorkspaceSummary = z.infer<typeof WorkspaceSummarySchema>;

export const WorkspacesSnapshotResponseSchema = z
  .object({
    revision: z.number().int().nonnegative(),
    workspaces: z.array(WorkspaceSummarySchema).readonly(),
    active_workspace_id: z.string().nullable(),
    recent_workspaces: z.array(z.string()).readonly(),
  })
  .readonly();
export type WorkspacesSnapshotResponse = z.infer<typeof WorkspacesSnapshotResponseSchema>;

export const OpenWorkspaceRequestSchema = z
  .object({
    repo_root: NonBlankWorkspacePathSchema,
  })
  .readonly();
export type OpenWorkspaceRequest = z.infer<typeof OpenWorkspaceRequestSchema>;

export const CloseWorkspaceResponseSchema = z
  .object({
    workspace_id: z.string(),
    closed: z.boolean(),
    active_workspace_id: z.string().nullable(),
  })
  .readonly();
export type CloseWorkspaceResponse = z.infer<typeof CloseWorkspaceResponseSchema>;

export const HealthResponseSchema = z
  .object({
    status: z.literal("ok"),
    app: z.enum(["agent-harness", "lockbay"]),
    workspaces_count: z.number().int().nonnegative(),
    total_active_agents: z.number().int().nonnegative(),
    active_workspace_id: z.string().nullable(),
    active_workspace: WorkspaceInfoSchema.nullable(),
    parent_pid: z.number().int().nullable(),
  })
  .readonly();
export type HealthResponse = z.infer<typeof HealthResponseSchema>;

export const WsTicketResponseSchema = z
  .object({
    ticket: z.string().min(1),
    expires_in_secs: z.number().int().positive(),
  })
  .readonly();
export type WsTicketResponse = z.infer<typeof WsTicketResponseSchema>;

export interface WorkspaceSlice {
  readonly summary: WorkspaceSummary;
  readonly info: WorkspaceInfo | null;
  readonly tasks: readonly TaskSpec[];
  readonly agents: readonly AgentSlotState[];
  readonly orchestratorRunning: boolean;
  readonly autoFixEnabled: boolean;
  readonly approvals: readonly ApprovalRequest[];
  readonly loaded: boolean;
}

export interface ActiveWorkspaceWorkSummary {
  readonly workspaceId: string;
  readonly name: string;
  readonly repoRoot: string;
  readonly activeAgents: number;
  readonly orchestratorRunning: boolean;
}

export interface BackgroundApprovalSummary {
  readonly workspaceId: string;
  readonly repoName: string;
  readonly approvalCount: number;
  readonly firstApproval: ApprovalRequest | null;
}

export function repoDisplayName(repoRoot: string): string {
  const parts = repoRoot.replace(/[\\/]+$/, "").split(/[\\/]/);
  return parts[parts.length - 1] || repoRoot;
}

export function makeTerminalKey(workspaceId: string, agentId: string): string {
  return `${workspaceId}:${agentId}`;
}

export function makeBusyKey(workspaceId: string, actionKey: string): string {
  return `${workspaceId}:${actionKey}`;
}
