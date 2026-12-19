import type { z } from "zod";
import { DiscoverySchema, JobsSchema } from "../types/personal";
import {
  type DefaultsPatch,
  DefaultsPatchSchema,
  DiagnosticsSchema,
  ProviderDiagnosticsSchema,
  SettingsSchema,
  SimulationRequestSchema,
  SimulationSchema,
} from "../types/settingsDefaults";
import { ApiError, isInstanceMismatchError } from "./apiErrors";
import { createTransport } from "./apiTransport";

const defaultsPath = "/api/settings/defaults";

export function createSettingsApi(baseUrl?: string) {
  const transport = createTransport(baseUrl);
  return {
    defaults: () => transport.get(defaultsPath, SettingsSchema),
    async patch(input: DefaultsPatch) {
      try {
        const value = await transport.patch(
          defaultsPath,
          SettingsSchema,
          DefaultsPatchSchema.parse(input),
        );
        return { kind: "saved", value } as const;
      } catch (error) {
        if (error instanceof ApiError && error.status === 409 && !isInstanceMismatchError(error)) {
          return { kind: "conflict", status: 409 } as const;
        }
        throw error;
      }
    },
    diagnostics: () => transport.get("/api/diagnostics", DiagnosticsSchema),
    providerDiagnostics: () =>
      transport.get("/api/diagnostics/providers", ProviderDiagnosticsSchema),
    simulate: (input: z.infer<typeof SimulationRequestSchema>) =>
      transport.post(
        "/api/policy/simulate",
        SimulationSchema,
        SimulationRequestSchema.parse(input),
      ),
    profiles: async () =>
      (await transport.get("/api/agents/discover", DiscoverySchema)).agents.filter(
        (agent) => agent.source === "profile",
      ),
    jobs: () => transport.get("/api/schedules/jobs", JobsSchema),
    health: transport.checkHealth,
  };
}
