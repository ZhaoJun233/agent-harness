import { type SkillsHub, useMcpTools } from "../hooks/useSkillsMcpHub";
import type { HubServer } from "../types/skillsHub";
import { RequestStatus, SecondaryDrawer } from "./SecondaryStage";

export function McpToolsDrawer({
  hub,
  server,
}: {
  readonly hub: SkillsHub;
  readonly server: HubServer;
}) {
  const { cached, result, error, pending, probe } = useMcpTools(
    hub.api,
    server,
    hub.servers.reload,
  );
  const data = result ?? cached.data;
  return (
    <SecondaryDrawer title={server.id} onClose={hub.close}>
      <p>只读白名单：{server.read_only ? "全部工具" : server.read_only_tools.join("、") || "无"}</p>
      <p>主动探测可能启动服务并发起 tools/list RPC，可能超时、繁忙或被禁用。不会调用工具。</p>
      <div className="secondary-tools">
        <button
          type="button"
          className="primary"
          disabled={!server.enabled || !server.runnable || pending || cached.loading}
          onClick={probe}
        >
          {pending ? "正在探测…" : "主动探测 (Probe)"}
        </button>
        {error && <span role="alert">{error}</span>}
      </div>
      {!result && <RequestStatus request={cached} />}
      {data && (
        <>
          <p role="status">
            {data.cached
              ? `缓存于 ${data.cached_at} · ${data.tools.length} 个工具`
              : "尚未探测，缓存为空。"}
          </p>
          {data.truncated && <p className="warning">工具列表或描述已截断。</p>}
          {data.tools.map((tool) => (
            <div className="setting-row" key={tool.name}>
              <div>
                <code>{tool.name}</code>
                <p>{tool.description}</p>
              </div>
              <span className={tool.read_only ? "badge ok" : "badge warning"}>
                {tool.read_only ? "只读" : "可写"}
              </span>
            </div>
          ))}
        </>
      )}
    </SecondaryDrawer>
  );
}
