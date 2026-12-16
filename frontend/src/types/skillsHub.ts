import { z } from "zod";
import { SkillSummarySchema } from "./agentOs";
import { SafeIdSchema } from "./protocol";

const bytes = (text: string) => new TextEncoder().encode(text).length;
export const SkillId = z
  .string()
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/)
  .refine((id) =>
    id.split(".").every((part) => part && !/^(con|aux|prn|nul|com[1-9]|lpt[1-9])$/i.test(part)),
  );
const summary = SkillSummarySchema.unwrap();
export const SkillDetailSchema = summary
  .extend({
    id: SkillId,
    source: summary.shape.scope,
    body: z.string(),
    body_bytes: z.number().int().nonnegative(),
  })
  .strict()
  .refine((doc) => doc.source === doc.scope && bytes(doc.body) === doc.body_bytes);

const cache = { cached: z.boolean(), cached_at: z.string().datetime({ offset: true }).nullable() };
const timeout = z.number().int().nonnegative().safe();
const serverSchema = z
  .object({
    ...cache,
    id: SafeIdSchema,
    enabled: z.boolean(),
    runnable: z.boolean(),
    read_only: z.boolean(),
    active: z.boolean(),
    source: z.enum(["config.toml", "mcp.d"]),
    idle_timeout_sec: timeout,
    call_timeout_sec: timeout,
    read_only_tools: z.array(z.string()),
  })
  .strict();
export const HubSchema = z.object({ servers: z.array(serverSchema) }).strict();
export type HubServer = z.infer<typeof serverSchema>;
const tool = z
  .object({
    name: z.string().refine((s) => !!s.trim() && bytes(s) <= 128 && !/\p{Cc}/u.test(s)),
    description: z
      .string()
      .refine((s) => bytes(s) <= 1024)
      .nullable(),
    read_only: z.boolean(),
  })
  .strict();
export const ToolsSchema = z
  .object({ ...cache, tools: z.array(tool).max(128), truncated: z.boolean() })
  .strict();
