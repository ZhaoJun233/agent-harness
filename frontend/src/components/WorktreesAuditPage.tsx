import { useWorktreesAudit } from "../hooks/useWorktreesAudit";
import { AuditTimelineSection } from "./AuditTimelineSection";
import {
  ChooseWorkspace,
  RequestStatus,
  type SecondaryContext,
  SecondaryDrawer,
  SecondaryStage,
} from "./SecondaryStage";

type Ledger = ReturnType<typeof useWorktreesAudit>;
function WorktreeList({ view }: { readonly view: Ledger }) {
  const { ledger, refresh, select, selected } = view;
  const data = ledger.data;
  return (
    <section aria-label="当前工作区隔离工作树">
      <h2>
        当前工作区 · 隔离工作树{" "}
        <button type="button" disabled={ledger.loading} onClick={refresh}>
          刷新工作树
        </button>
      </h2>
      <RequestStatus request={ledger} />
      {data && (
        <>
          <p>
            快照 {data.as_of} · 启动扫描 TTL {data.startup_ttl_ms / 1000}s · 周期 TTL{" "}
            {data.effective_ttl_ms}ms
          </p>
          <p>
            内核跳过活跃进程，删除前再次检查。仅非终态 Goal 的非活跃 Worker 按更新时间计算
            TTL，预计时间不保证保留期限。合并、拆解与回收由内核仲裁。
          </p>
          <div className="secondary-table">
            <table aria-label="只读工作树台账">
              <thead>
                <tr>
                  <th>工作树 / 归属</th>
                  <th>分支 · Goal / 进程</th>
                  <th>状态 / 保留原因</th>
                  <th>预计到期</th>
                  <th>只读</th>
                </tr>
              </thead>
              <tbody>
                {data.items.map((item) => (
                  <tr key={item.worktree_id} data-selected={selected === item.worktree_id}>
                    <td>
                      <code>{item.worktree_id}</code>
                      <p>{item.ownership}</p>
                    </td>
                    <td>
                      {item.branch}
                      <p>
                        {item.goal_id ?? "未知"} / {item.process_id ?? "未知"}
                      </p>
                    </td>
                    <td>
                      {item.status}
                      <p>{item.retention_reason}</p>
                    </td>
                    <td>{item.expires_at ?? "—"}</td>
                    <td>
                      <button
                        type="button"
                        title={item.disabled_reason}
                        aria-expanded={selected === item.worktree_id}
                        onClick={() => select(item.worktree_id)}
                      >
                        查看 Diff
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {!data.items.length && <p>当前工作区没有受管工作树。</p>}
        </>
      )}
    </section>
  );
}

function DiffDrawer({ view }: { readonly view: Ledger }) {
  const { diff, selected, close } = view;
  return (
    <SecondaryDrawer title={`${selected} · 只读 Diff`} onClose={close}>
      <RequestStatus request={diff} />
      {diff.data && (
        <>
          <p>
            基线 {diff.data.base_commit ?? "未知"} · {diff.data.files.length} 个文件
          </p>
          <pre>{diff.data.diff || "暂无差异"}</pre>
        </>
      )}
    </SecondaryDrawer>
  );
}

export function WorktreesAuditPage(props: SecondaryContext) {
  const view = useWorktreesAudit(props.baseUrl, props.workspaceId);
  return (
    <SecondaryStage
      title="Worktrees & 安全审计"
      description="工作树按当前工作区展示，审批与停止记录覆盖本机所有工作区。"
      drawer={view.selected && <DiffDrawer key={view.selected} view={view} />}
    >
      {props.workspaceId ? <WorktreeList view={view} /> : <ChooseWorkspace {...props} />}
      <AuditTimelineSection api={view.api} />
    </SecondaryStage>
  );
}
