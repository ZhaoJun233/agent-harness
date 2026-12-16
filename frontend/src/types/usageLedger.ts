import { z } from "zod";
import { GoalStateSchema, ProcessKindSchema } from "./agentOs";

const count = z.number().int().nonnegative().safe();
const decimal = z.string().regex(/^(0|[1-9]\d{0,38})$/);
const currency = z.string().regex(/^[A-Z]{3}$/);
const amount = z
  .object({
    tokens: decimal.nullable(),
    costs: z.record(currency, decimal),
    requests: count,
    missing_tokens: count,
    missing_cost: count,
  })
  .strict();
const limit = decimal.refine((value) => value !== "0");
const limits = z
  .object({
    tokens: limit.nullable(),
    cost: z.object({ currency, minor: limit }).strict().nullable(),
  })
  .strict();
const process = z
  .object({
    process_id: z.string(),
    kind: ProcessKindSchema,
    preset_id: z.string(),
    model_name: z.string().nullable(),
    reasoning_effort: z.string().nullable(),
    usage: amount,
  })
  .strict();
const budget = { usage: amount, usage_limits: limits, exhausted: z.boolean() };
const goal = z
  .object({
    ...budget,
    goal_id: z.string(),
    title: z.string(),
    state: GoalStateSchema,
    processes: z.array(process),
    exhausted_reason: z.literal("Goal usage budget exhausted").nullable(),
    process_exec_ms: decimal.nullable(),
  })
  .strict();
const group = z.object({ preset_id: z.string(), model_name: z.string(), usage: amount }).strict();
const task = z
  .object({ ...budget, task_id: z.string(), online: z.boolean(), paused: z.boolean() })
  .strict();
export const UsageSummarySchema = z
  .object({
    agent_os: z
      .object({
        totals: amount,
        goals: z.array(goal),
        goals_count: count,
        by_provider_model: z.array(group),
        exhausted_count: count,
        process_exec_ms: decimal.nullable(),
        execution_scope: z.literal("current_daemon_process_sum"),
        execution_measured_goals: count,
        execution_unmeasured_goals: count,
      })
      .strict(),
    task_ledger: z
      .object({
        totals: amount,
        tasks: z.array(task),
        tasks_count: count,
        online_count: count,
        paused_count: count,
        exhausted_count: count,
        lease_ms: count,
      })
      .strict(),
    offset: count.max(4294967295),
    limit: count.min(1).max(200),
  })
  .strict();
export type UsageAmount = z.infer<typeof amount>;
export type UsageLimits = z.infer<typeof limits>;
export type UsageGoal = z.infer<typeof goal>;
export type UsageSummary = z.infer<typeof UsageSummarySchema>;

const currencies = new Set(Intl.supportedValuesOf("currency"));
export function formatMinor(currency: string, minor: string) {
  if (!currencies.has(currency)) return `${minor} minor ${currency}`;
  const digits = new Intl.NumberFormat("en", { style: "currency", currency }).resolvedOptions()
    .maximumFractionDigits;
  if (!digits) return `${minor} ${currency}`;
  const padded = minor.padStart(digits + 1, "0");
  return `${padded.slice(0, -digits)}.${padded.slice(-digits)} ${currency}`;
}
