import { formatAgentWithId } from "../hooks/useAgentAliases";
import type { WorkspaceFilesHandle } from "../hooks/useWorkspaceFiles";
import type { AgentSlotState, TaskSpec } from "../types/protocol";
import { FilePreviewPane } from "./FilePreviewPane";
import { RefreshIcon } from "./Icons";
import { WorkspaceFileTree } from "./WorkspaceFileTree";

export interface WorkspaceFilesTabProps {
  readonly files: WorkspaceFilesHandle;
  readonly slots: readonly AgentSlotState[];
  readonly tasks?: readonly TaskSpec[];
  readonly aliases: Readonly<Record<string, string>>;
  readonly compact?: boolean;
  readonly onInsertToTerminal: (relPath: string) => void;
}

function buildWorktreeOptions(
  slots: readonly AgentSlotState[],
  tasks: readonly TaskSpec[],
  aliases: Readonly<Record<string, string>>,
) {
  const seen = new Set<string>();
  const items: Array<{ readonly id: string; readonly label: string }> = [];
  for (const slot of slots) {
    if (!slot.worktree_id || seen.has(slot.worktree_id)) continue;
    seen.add(slot.worktree_id);
    items.push({
      id: slot.worktree_id,
      label: `${formatAgentWithId(slot.agent_id, aliases)} · harness/${slot.worktree_id}`,
    });
  }
  for (const task of tasks) {
    if (!task.worktree_id || seen.has(task.worktree_id)) continue;
    seen.add(task.worktree_id);
    items.push({
      id: task.worktree_id,
      label: `${task.title} · harness/${task.worktree_id}`,
    });
  }
  return items;
}

export function WorkspaceFilesTab({
  files,
  slots,
  tasks = [],
  aliases,
  compact = false,
  onInsertToTerminal,
}: WorkspaceFilesTabProps) {
  const worktreeOptions = buildWorktreeOptions(slots, tasks, aliases);

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="flex items-center justify-between gap-2 border-b border-[var(--border-hairline)] bg-[var(--bg-chrome)] px-3 py-1.5">
        <div className="flex min-w-0 items-center gap-2 text-2xs">
          <span className="shrink-0 text-[var(--text-muted)]">查看范围</span>
          <select
            aria-label="切换文件预览源"
            value={files.sourceWorktreeId ?? ""}
            onChange={(e) => files.setSourceWorktreeId(e.target.value || null)}
            className="max-w-52 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 py-0.5 font-mono text-2xs text-[var(--text-primary)]"
          >
            <option value="">主仓库（{files.rootLabel || "HEAD"}）</option>
            {worktreeOptions.map((item) => (
              <option key={item.id} value={item.id}>
                {item.label}
              </option>
            ))}
          </select>
        </div>

        <button
          type="button"
          title="刷新文件树"
          onClick={files.refreshRoot}
          className="rounded-md border border-[var(--border-subtle)] p-1 text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
        >
          <RefreshIcon className="h-3 w-3" />
        </button>
      </div>

      {files.error && (
        <div className="border-b border-rose-500/30 bg-[var(--cta-danger-bg)] px-3 py-1 text-2xs text-[var(--state-danger)]">
          {files.error}
        </div>
      )}

      <div className={`flex min-h-0 flex-1 overflow-hidden ${compact ? "flex-col" : "flex-row"}`}>
        <WorkspaceFileTree
          entriesByDir={files.entriesByDir}
          expandedDirs={files.expandedDirs}
          selectedRelPath={files.selectedRelPath}
          loading={files.treeLoading}
          compact={compact}
          onToggleDir={files.toggleDir}
          onSelectFile={(rel) => void files.selectFile(rel)}
        />
        <FilePreviewPane
          preview={files.preview}
          loading={files.previewLoading}
          onInsertToTerminal={onInsertToTerminal}
        />
      </div>
    </div>
  );
}
