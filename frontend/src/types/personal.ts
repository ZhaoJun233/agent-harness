import { z } from "zod";
import { SafeIdSchema } from "./protocol";

const personalId = SafeIdSchema.refine(
  (value) => !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(value),
);
const cursor = z
  .string()
  .regex(/^[1-9][0-9]{0,18}$/)
  .refine((value) => value.length < 19 || value <= "9223372036854775807");
const utc = z.string().datetime({ precision: 0 });
const manualText = z.string().refine((raw) => {
  const value = raw.trim();
  const length = new TextEncoder().encode(value).length;
  return (
    length > 0 &&
    length <= 2048 &&
    !/\p{Cc}/u.test(raw) &&
    !/bearer |-----begin |sk-|ghp_|github_pat_|xoxb-|akia|authorization:|lockbay_token|api_key|api-key|password=|token=|[a-f0-9]{64}/i.test(
      value,
    )
  );
});
const PersonalAgentSchema = z
  .object({
    id: personalId,
    preset_id: z.enum(["claude", "codex", "gemini"]),
    source: z.enum(["builtin", "profile"]),
    available: z.boolean(),
  })
  .strict();
export const DiscoverySchema = z
  .object({ agents: z.array(PersonalAgentSchema).min(3).max(67) })
  .strict();
const ServerSchema = z
  .object({ id: personalId, transport: z.literal("stdio"), status: z.literal("DECLARED") })
  .strict();
export const ServersSchema = z.object({ servers: z.array(ServerSchema).max(64) }).strict();
const JobSchema = z
  .object({
    id: personalId,
    cron: z.string().regex(/^(?:[0-9]|[1-5][0-9]) (?:[0-9]|1[0-9]|2[0-3]) \* \* \*$/),
    action: z.literal("discover"),
    enabled: z.boolean(),
    mode: z.literal("PREVIEW"),
    next_at: utc.nullable(),
  })
  .strict()
  .refine((job) => job.enabled === (job.next_at !== null));
export const JobsSchema = z.object({ as_of: utc, jobs: z.array(JobSchema).max(64) }).strict();
const ProvenanceSchema = z.object({ source: z.literal("manual"), created_at: utc }).strict();
export const MemoryRecordSchema = z
  .object({
    id: cursor,
    text: manualText,
    provenance: ProvenanceSchema,
    state: z.literal("ACTIVE"),
  })
  .strict();
export const RecordsSchema = z
  .object({ records: z.array(MemoryRecordSchema).max(50), next_after: cursor.nullable() })
  .strict();
export const NewRecordSchema = z.object({ text: manualText }).strict();
export const DeletedRecordSchema = z.object({ id: cursor, deleted: z.literal(true) }).strict();
