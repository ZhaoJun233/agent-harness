import { type SkillsHub, useSkillsMcpHub } from "../hooks/useSkillsMcpHub";
import type { SkillSummary } from "../types/agentOs";
import { McpToolsDrawer } from "./McpToolsDrawer";
import {
  ChooseWorkspace,
  RequestStatus,
  type SecondaryContext,
  SecondaryStage,
} from "./SecondaryStage";
import { SkillDisclosureDrawer } from "./SkillDisclosureDrawer";

const scopes = [
  ["all", "全部"],
  ["builtin", "Builtin"],
  ["user", "用户"],
  ["project", "项目"],
] as const;

function SkillsList({ hub }: { readonly hub: SkillsHub }) {
  return (
    <>
      <div className="secondary-tools">
        <div className="segments">
          {scopes.map(([value, label]) => (
            <button
              type="button"
              key={value}
              aria-pressed={value === hub.scope}
              onClick={() => hub.changeScope(value)}
            >
              {label}
            </button>
          ))}
        </div>
        <input
          type="search"
          aria-label="搜索 Skill"
          placeholder="按 ID、名称或摘要搜索"
          value={hub.query}
          onChange={(event) => hub.search(event.target.value)}
        />
      </div>
      <p>同名技能按项目、用户、内置的顺序生效。打开正文时才读取内容。</p>
      <RequestStatus request={hub.index} />
      <div className="secondary-table">
        <table aria-label="共享 Skills 索引">
          <thead>
            <tr>
              <th>Skill ID 与名称</th>
              <th>生效层级</th>
              <th>触发摘要</th>
              <th>正文</th>
            </tr>
          </thead>
          <tbody>
            {hub.visible.map((skill) => (
              <tr key={skill.id} data-selected={hub.selected === skill.id}>
                <td>
                  <code>{skill.id}</code>
                  <p>{skill.name}</p>
                </td>
                <td>
                  <span className="badge info">{skill.scope}</span>
                </td>
                <td>{skill.trigger_summary}</td>
                <td>
                  <button
                    type="button"
                    aria-expanded={hub.selected === skill.id}
                    onClick={() => hub.select(skill.id)}
                  >
                    {hub.selected === skill.id ? "收起" : "查看正文"}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {!hub.visible.length && !hub.index.loading && <p>暂无匹配的技能。可刷新索引后重试。</p>}
    </>
  );
}

function HubList({ hub }: { readonly hub: SkillsHub }) {
  return (
    <>
      <p>
        本机守护进程复用 stdio
        热连接，隔离控制面与提供方凭据。池中有记录不代表服务健康。查看快照不会启动服务。
      </p>
      <RequestStatus request={hub.servers} />
      <div className="secondary-table">
        <table aria-label="托管 MCP 服务">
          <thead>
            <tr>
              <th>服务与来源</th>
              <th>连接池快照</th>
              <th>只读范围</th>
              <th>空闲 / 调用超时</th>
              <th>工具快照</th>
            </tr>
          </thead>
          <tbody>
            {hub.servers.data?.servers.map((server) => (
              <tr key={server.id} data-selected={hub.selected === server.id}>
                <td>
                  <code>{server.id}</code>
                  <p>{server.source}</p>
                </td>
                <td>
                  {server.enabled ? "启用" : "禁用"} · {server.runnable ? "可运行" : "不可运行"}
                  <p>{server.active ? "池中有记录" : "池中无记录"}</p>
                </td>
                <td>
                  {server.read_only ? "全部只读" : `${server.read_only_tools.length} 个白名单工具`}
                </td>
                <td>
                  {server.idle_timeout_sec}s / {server.call_timeout_sec}s
                </td>
                <td>
                  <button
                    type="button"
                    aria-expanded={hub.selected === server.id}
                    onClick={() => hub.select(server.id)}
                  >
                    {server.cached ? "查看缓存" : "未探测 · 查看"}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {hub.servers.data?.servers.length === 0 && <p>尚未配置 MCP 服务。</p>}
    </>
  );
}

export function SkillsMcpPage(
  props: SecondaryContext & { readonly skills: readonly SkillSummary[] },
) {
  const { baseUrl, workspaceId, skills } = props;
  const hub = useSkillsMcpHub(baseUrl, workspaceId, skills);
  const server = hub.servers.data?.servers.find((s) => s.id === hub.selected);
  const skill = hub.visible.find((s) => s.id === hub.selected);
  const drawer = hub.mcp
    ? server && <McpToolsDrawer key={server.id} hub={hub} server={server} />
    : workspaceId &&
      skill && (
        <SkillDisclosureDrawer key={skill.id} hub={hub} workspaceId={workspaceId} skill={skill} />
      );
  return (
    <SecondaryStage
      title="能力中心 · Skills & MCP"
      description="查看当前工作区生效的技能与本机托管的 MCP 工具。"
      drawer={drawer}
      actions={
        <div className="flex flex-wrap items-center gap-2">
          <div className="segments">
            <button type="button" aria-pressed={!hub.mcp} onClick={() => hub.changeTab(false)}>
              共享 Skills
            </button>
            <button type="button" aria-pressed={hub.mcp} onClick={() => hub.changeTab(true)}>
              托管 MCP Hub
            </button>
          </div>
          {(workspaceId || hub.mcp) && (
            <button type="button" onClick={hub.refresh}>
              刷新
            </button>
          )}
        </div>
      }
    >
      {hub.mcp ? (
        <HubList hub={hub} />
      ) : workspaceId ? (
        <SkillsList hub={hub} />
      ) : (
        <ChooseWorkspace {...props} />
      )}
    </SecondaryStage>
  );
}
