import { z } from "zod";
import { SafeIdSchema } from "./protocol";

const timestamp = z.string().datetime({ offset: true });
const count = z.number().int().safe().nonnegative();
const item = z
  .object({
    worktree_id: SafeIdSchema,
    branch: z.string(),
    ownership: z.enum(["process", "task", "unknown"]),
    goal_id: z.string().nullable(),
    process_id: z.string().nullable(),
    status: z.enum(["live", "unknown", "COMPLETED", "FAILED", "CANCELLED", "REAPED"]),
    expires_at: timestamp.nullable(),
    retention_reason: z.enum([
      "unknown",
      "live",
      "task",
      "terminal_goal",
      "non_worker",
      "worker_ttl",
    ]),
    can_merge: z.literal(false),
    can_teardown: z.literal(false),
    disabled_reason: z.string(),
  })
  .strict();
export const WorktreeLedgerSchema = z
  .object({
    as_of: timestamp,
    effective_ttl_ms: count,
    startup_ttl_ms: count,
    items: z.array(item),
  })
  .strict();

export const AuditResult = z.enum(["pending", "approved", "denied", "reused", "stopped"]);
export const AuditAction = z.enum([
  "git_config_override",
  "git_push",
  "destructive_git",
  "shell_context",
  "privilege_escalation",
  "shell_execution",
  "encoded_command",
  "network_transfer",
  "unparseable_command",
  "outside_workspace",
  "stop",
]);
const id = z.string().regex(/^[0-9a-f]{32}$/);
const eventSchema = z
  .object({
    utc_ms: count,
    event_id: id,
    correlation_id: id,
    action: AuditAction,
    result: AuditResult,
    reason_code: z.enum([
      "requested",
      "decision",
      "cancelled",
      "inactive",
      "worker",
      "hook",
      "kill",
      "drain",
    ]),
    reuse_scope: z.enum(["none", "task"]),
  })
  .strict();
export const AuditPageSchema = z
  .object({ status: z.enum(["ok", "missing"]), events: z.array(eventSchema).max(200) })
  .strict();
export type AuditEvent = z.infer<typeof eventSchema>;
export type AuditFilter = Partial<Pick<AuditEvent, "result" | "action" | "correlation_id">>;
export type AuditCursor = Pick<AuditEvent, "utc_ms" | "event_id">;
