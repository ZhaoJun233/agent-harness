import { useState } from "react";
import type { WorkspaceFileEntry } from "../types/requests";
import { ChevronIcon, FileIcon, FolderIcon, LockIcon } from "./Icons";

export interface WorkspaceFileTreeProps {
  readonly entriesByDir: Readonly<Record<string, readonly WorkspaceFileEntry[]>>;
  readonly expandedDirs: ReadonlySet<string>;
  readonly selectedRelPath: string | null;
  readonly loading: boolean;
  readonly compact?: boolean;
  readonly width?: number;
  readonly hasExternalSash?: boolean;
  readonly onToggleDir: (relPath: string) => void;
  readonly onSelectFile: (relPath: string) => void;
}

function EntryGlyph({
  isDir,
  expanded,
  isSensitive,
}: {
  readonly isDir: boolean;
  readonly expanded: boolean;
  readonly isSensitive: boolean;
}) {
  if (isDir) {
    return (
      <>
        <ChevronIcon
          className={`h-3 w-3 text-[var(--text-muted)] transition-transform ${
            expanded ? "rotate-90" : ""
          }`}
        />
        <FolderIcon className="h-3.5 w-3.5 text-[var(--state-running)]" />
      </>
    );
  }
  return (
    <>
      <span className="w-3 shrink-0" />
      {isSensitive ? (
        <LockIcon className="h-3.5 w-3.5 text-[var(--state-warning)]" />
      ) : (
        <FileIcon className="h-3.5 w-3.5 text-[var(--text-muted)]" />
      )}
    </>
  );
}

function TreeNodeRow(opts: {
  readonly entry: WorkspaceFileEntry;
  readonly depth: number;
  readonly filter: string;
  readonly props: WorkspaceFileTreeProps;
}) {
  const { entry, depth, filter, props } = opts;
  const expanded = props.expandedDirs.has(entry.rel_path);
  const selected = props.selectedRelPath === entry.rel_path;
  const tone = entry.is_ignored
    ? "text-[var(--text-muted)] opacity-65"
    : selected
      ? "font-medium text-[var(--text-primary)]"
      : "text-[var(--text-secondary)]";

  return (
    <div>
      <button
        type="button"
        title={entry.rel_path}
        style={{ paddingLeft: `${6 + Math.min(depth, 8) * 12}px` }}
        onClick={() =>
          entry.is_dir ? props.onToggleDir(entry.rel_path) : props.onSelectFile(entry.rel_path)
        }
        className={`flex w-full items-center gap-1.5 rounded-md border py-1 pr-2 text-left text-2xs transition ${
          selected
            ? "border-[var(--state-running)] bg-[var(--bg-elevated)]"
            : "border-transparent hover:bg-[var(--bg-elevated)]"
        } ${tone}`}
      >
        <EntryGlyph isDir={entry.is_dir} expanded={expanded} isSensitive={entry.is_sensitive} />
        <span className="min-w-0 flex-1 truncate font-mono">{entry.name}</span>
      </button>

      {entry.is_dir && expanded && (
        <TreeBranch dirPath={entry.rel_path} depth={depth + 1} filter={filter} props={props} />
      )}
    </div>
  );
}

function TreeBranch(opts: {
  readonly dirPath: string;
  readonly depth: number;
  readonly filter: string;
  readonly props: WorkspaceFileTreeProps;
}) {
  const { dirPath, depth, filter, props } = opts;
  const entries = props.entriesByDir[dirPath] ?? [];
  const query = filter.trim().toLowerCase();
  const visible = query
    ? entries.filter((item) => item.is_dir || item.name.toLowerCase().includes(query))
    : entries;

  return (
    <>
      {visible.map((entry) => (
        <TreeNodeRow
          key={entry.rel_path}
          entry={entry}
          depth={depth}
          filter={filter}
          props={props}
        />
      ))}
    </>
  );
}

export function WorkspaceFileTree(props: WorkspaceFileTreeProps) {
  const [filter, setFilter] = useState("");
  const rootEntries = props.entriesByDir[""] ?? [];
  const borderCls = props.compact
    ? "max-h-44 w-full border-b border-[var(--border-hairline)]"
    : props.hasExternalSash
      ? ""
      : "border-r border-[var(--border-hairline)]";

  return (
    <aside
      data-workspace-file-tree="true"
      style={props.compact ? undefined : { width: `${props.width ?? 208}px` }}
      className={`flex shrink-0 flex-col bg-[var(--bg-sidebar)] ${borderCls}`}
    >
      <div className="border-b border-[var(--border-hairline)] p-2">
        <input
          type="search"
          aria-label="筛选工作区文件"
          placeholder="筛选文件名..."
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          className="w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 py-1 text-2xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)]"
        />
      </div>

      <div className="min-h-0 flex-1 space-y-0.5 overflow-x-auto overflow-y-auto p-1.5">
        {props.loading && rootEntries.length === 0 ? (
          <p className="p-3 text-center text-2xs text-[var(--text-muted)]">加载目录中...</p>
        ) : rootEntries.length === 0 ? (
          <p className="p-3 text-center text-2xs text-[var(--text-muted)]">目录为空</p>
        ) : (
          <TreeBranch dirPath="" depth={0} filter={filter} props={props} />
        )}
      </div>
    </aside>
  );
}
