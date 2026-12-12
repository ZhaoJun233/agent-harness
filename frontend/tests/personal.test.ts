import { expect, it } from "vitest";
import {
  DeletedRecordSchema,
  DiscoverySchema,
  JobsSchema,
  MemoryRecordSchema,
  NewRecordSchema,
  RecordsSchema,
  ServersSchema,
} from "../src/types/personal";
import samples from "./personal.json";

it("shares manual admission cases with lockbayd", () => {
  for (const input of samples.valid) expect(NewRecordSchema.safeParse(input).success).toBe(true);
  for (const input of samples.invalid) expect(NewRecordSchema.safeParse(input).success).toBe(false);
  expect(NewRecordSchema.safeParse({ text: "中".repeat(683) }).success).toBe(false);
});

it("validates nested personal DTOs and wire boundaries", () => {
  const now = "2026-01-01T00:00:00Z";
  const record = {
    id: "1",
    text: "notes",
    state: "ACTIVE",
    provenance: { source: "manual", created_at: now },
  };
  expect(MemoryRecordSchema.parse(record)).toEqual(record);
  expect(RecordsSchema.safeParse({ records: [record], next_after: null }).success).toBe(true);
  expect(
    RecordsSchema.safeParse({ records: [record], next_after: "9223372036854775808" }).success,
  ).toBe(false);
  expect(DeletedRecordSchema.safeParse({ id: "01", deleted: true }).success).toBe(false);
  expect(MemoryRecordSchema.safeParse({ ...record, provenance: null }).success).toBe(false);
  const agents = ["claude", "codex", "gemini"].map((id) => ({
    id,
    preset_id: id,
    source: "builtin",
    available: false,
  }));
  expect(DiscoverySchema.safeParse({ agents }).success).toBe(true);
  expect(
    DiscoverySchema.safeParse({ agents: [...agents, { ...agents[0], resolved_path: "private" }] })
      .success,
  ).toBe(false);
  expect(
    ServersSchema.safeParse({ servers: [{ id: "notes", transport: "stdio", status: "CONNECTED" }] })
      .success,
  ).toBe(false);
  const job = {
    id: "daily",
    cron: "0 0 * * *",
    action: "discover",
    mode: "PREVIEW",
    enabled: false,
    next_at: null,
  };
  expect(JobsSchema.safeParse({ as_of: now, jobs: [job] }).success).toBe(true);
  expect(JobsSchema.safeParse({ as_of: now, jobs: [{ ...job, enabled: true }] }).success).toBe(
    false,
  );
});
