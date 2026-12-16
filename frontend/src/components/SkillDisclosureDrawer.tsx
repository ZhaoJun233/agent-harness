import { type SkillsHub, useSkillDetail } from "../hooks/useSkillsMcpHub";
import type { SkillSummary } from "../types/agentOs";
import { RequestStatus, SecondaryDrawer } from "./SecondaryStage";

export function SkillDisclosureDrawer({
  hub,
  workspaceId,
  skill,
}: {
  readonly hub: SkillsHub;
  readonly workspaceId: string;
  readonly skill: SkillSummary;
}) {
  const request = useSkillDetail(hub.api, workspaceId, skill.id);
  const doc = request.data;
  return (
    <SecondaryDrawer title={skill.id} onClose={hub.close}>
      <RequestStatus request={request} />
      {doc && (
        <>
          <strong>{doc.name}</strong>
          <div className="secondary-tools">
            <span className="badge info">来源 · {doc.source}</span>
            <code>{doc.body_bytes} B</code>
          </div>
          <p>{doc.trigger_summary}</p>
          {doc.source !== skill.scope && (
            <p className="warning">生效层级已变更，当前正文来自 {doc.source}。请刷新索引。</p>
          )}
          <pre>{doc.body}</pre>
        </>
      )}
    </SecondaryDrawer>
  );
}
