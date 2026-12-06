import { useState } from "react";
import { FILE_TREE_SNAP_COLLAPSE_PX } from "../hooks/inspectorTabLayout";
import {
  FILE_TREE_DEFAULT_WIDTH,
  FILE_TREE_MAX_WIDTH,
  FILE_TREE_MIN_WIDTH,
} from "../hooks/layoutPrefsSchema";
import { formatAgentWithId } from "../hooks/useAgentAliases";
import type { CodeEditorHandle } from "../hooks/useCodeEditor";
import { useSplitResize } from "../hooks/useSplitResize";
import type { WorkspaceFilesHandle } from "../hooks/useWorkspaceFiles";
import type { AgentSlotState, TaskSpec } from "../types/protocol";
import type { EditorScopeControl } from "./CodeEditorChrome";
import { CodeEditorPane } from "./CodeEditorPane";
import { SplitSash } from "./SplitSash";
import { WorkspaceFileTree } from "./WorkspaceFileTree";

export interface WorkspaceFilesTabProps {
  readonly files: WorkspaceFilesHandle;
  readonly editor: CodeEditorHandle;
  readonly slots: readonly AgentSlotState[];
  readonly tasks?: readonly TaskSpec[];
  readonly aliases: Readonly<Record<string, string>>;
  readonly compact?: boolean;
  readonly fileTreeOpen?: boolean;
  readonly fileTreeWidth?: number;
  readonly closeActiveEditorTabSeq?: number;
  readonly onToggleFileTree?: () => void;
  readonly onCommitFileTreeWidth?: (width: number) => void;
  readonly onCollapseFileTree?: () => void;
  readonly onResetFileTreeWidth?: () => void;
  readonly onInsertToTerminal: (relPath: string) => void;
  readonly onInsertSnippetToTerminal?: (token: string) => void;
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
    items.push({ id: task.worktree_id, label: `${task.title} · harness/${task.worktree_id}` });
  }
  return items;
}

function FilesTreeSection({
  files,
  editor,
  compact,
  activeTreeWidth,
  selectedTreePath,
  treeResize,
}: {
  readonly files: WorkspaceFilesHandle;
  readonly editor: CodeEditorHandle;
  readonly compact: boolean;
  readonly activeTreeWidth: number;
  readonly selectedTreePath: string | null;
  readonly treeResize: ReturnType<typeof useSplitResize>;
}) {
  return (
    <>
      <WorkspaceFileTree
        entriesByDir={files.entriesByDir}
        expandedDirs={files.expandedDirs}
        selectedRelPath={selectedTreePath}
        loading={files.treeLoading}
        compact={compact}
        width={activeTreeWidth}
        hasExternalSash={!compact}
        onToggleDir={files.toggleDir}
        onSelectFile={(rel) => void editor.openFile(rel, files.sourceWorktreeId)}
      />
      {!compact && (
        <SplitSash
          axis="col"
          label="调整文件树宽度"
          valueNow={activeTreeWidth}
          valueMin={FILE_TREE_MIN_WIDTH}
          valueMax={FILE_TREE_MAX_WIDTH}
          valueText={`${activeTreeWidth} px`}
          dragging={treeResize.dragging}
          snappedCollapsed={treeResize.snappedCollapsed}
          badgeText={treeResize.snappedCollapsed ? "松手折叠" : `${activeTreeWidth} px`}
          onPointerDown={treeResize.handlePointerDown}
          onDoubleClick={treeResize.handleDoubleClick}
          onKeyDown={treeResize.handleKeyDown}
        />
      )}
    </>
  );
}

export function WorkspaceFilesTab(props: WorkspaceFilesTabProps) {
  const { files, editor, slots, tasks = [], aliases, compact = false } = props;
  const [localOpen, setLocalOpen] = useState(true);
  const [localWidth, setLocalWidth] = useState(FILE_TREE_DEFAULT_WIDTH);
  const effectiveOpen = props.fileTreeOpen ?? localOpen;
  const width = props.fileTreeWidth ?? localWidth;

  const treeResize = useSplitResize({
    axis: "col",
    value: width,
    min: FILE_TREE_MIN_WIDTH,
    max: FILE_TREE_MAX_WIDTH,
    snapCollapseThreshold: FILE_TREE_SNAP_COLLAPSE_PX,
    onCommit: props.onCommitFileTreeWidth ?? ((w: number) => setLocalWidth(w)),
    onSnapCollapse: props.onCollapseFileTree ?? (() => setLocalOpen(false)),
    onReset: props.onResetFileTreeWidth ?? (() => setLocalWidth(FILE_TREE_DEFAULT_WIDTH)),
  });
  const activeTreeWidth = treeResize.liveValue ?? width;
  const selectedTreePath =
    editor.activeTab?.worktreeId === files.sourceWorktreeId ? editor.activeTab.relPath : null;

  const scopeControl: EditorScopeControl = {
    treeOpen: effectiveOpen,
    sourceWorktreeId: files.sourceWorktreeId,
    rootLabel: files.rootLabel,
    worktreeOptions: buildWorktreeOptions(slots, tasks, aliases),
    onToggleTree: props.onToggleFileTree ?? (() => setLocalOpen((v) => !v)),
    onChangeSourceWorktreeId: files.setSourceWorktreeId,
    onRefreshTree: files.refreshRoot,
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      {files.error && (
        <div className="border-b border-rose-500/30 bg-[var(--cta-danger-bg)] px-3 py-1 text-2xs text-[var(--state-danger)]">
          {files.error}
        </div>
      )}
      <div className={`flex min-h-0 flex-1 overflow-hidden ${compact ? "flex-col" : "flex-row"}`}>
        {effectiveOpen && (
          <FilesTreeSection
            files={files}
            editor={editor}
            compact={compact}
            activeTreeWidth={activeTreeWidth}
            selectedTreePath={selectedTreePath}
            treeResize={treeResize}
          />
        )}
        <CodeEditorPane
          editor={editor}
          slots={slots}
          aliases={aliases}
          scopeControl={scopeControl}
          closeActiveSignal={props.closeActiveEditorTabSeq}
          onInsertToTerminal={props.onInsertToTerminal}
          onInsertSnippetToTerminal={props.onInsertSnippetToTerminal}
        />
      </div>
    </div>
  );
}
