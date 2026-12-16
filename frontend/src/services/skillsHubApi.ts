import { SafeIdSchema } from "../types/protocol";
import { HubSchema, SkillDetailSchema, SkillId, ToolsSchema } from "../types/skillsHub";
import { createAgentOsApi } from "./agentOsApi";
import { createTransport } from "./apiTransport";

const hub = "/api/mcp/hub/servers";
export function createSkillsHubApi(baseUrl: string) {
  const { get, post } = createTransport(baseUrl);
  return {
    index: createAgentOsApi(baseUrl).listWorkspaceSkills,
    skill: (ws: string, id: string) =>
      get(
        `/api/workspaces/${SafeIdSchema.parse(ws)}/skills/${SkillId.parse(id)}`,
        SkillDetailSchema.refine((doc) => doc.id === id),
      ),
    servers: () => get(hub, HubSchema),
    tools: (id: string) => get(`${hub}/${SafeIdSchema.parse(id)}/tools`, ToolsSchema),
    probe: (id: string) => post(`${hub}/${SafeIdSchema.parse(id)}/probe`, ToolsSchema, {}),
  };
}
