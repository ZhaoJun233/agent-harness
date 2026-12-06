import type { ParsedDiffFile } from "../types/diff";
import type { DiffFileStat } from "../types/protocol";
import { PanelIcon } from "./Icons";

export interface DiffFileSidebarProps {
  readonly files: readonly ParsedDiffFile[];
  readonly selectedFileId: string | null;
  readonly compact?: boolean;
  readonly width?: number;
  readonly hasExternalSash?: boolean;
  readonly onCollapse?: () => void;
  readonly onSelectFile: (fileId: string) => void;
}

const STATUS_BADGE: Record<
  DiffFileStat["status"],
  { readonly code: string; readonly cls: string }
> = {
  added: { code: "A", cls: "bg-emerald-500/15 text-[var(--state-completed)]" },
  modified: { code: "M", cls: "bg-sky-500/15 text-[var(--state-running)]" },
  deleted: { code: "D", cls: "bg-rose-500/15 text-[var(--state-danger)]" },
  renamed: { code: "R", cls: "bg-amber-500/15 text-[var(--state-warning)]" },
};

export function DiffFileSidebar({
  files,
  selectedFileId,
  compact = false,
  width = 208,
  hasExternalSash = false,
  onCollapse,
  onSelectFile,
}: DiffFileSidebarProps) {
  const layoutCls = compact
    ? "max-h-36 w-full border-b border-[var(--border-hairline)]"
    : hasExternalSash
      ? ""
      : "border-r border-[var(--border-hairline)]";

  return (
    <aside
      data-diff-file-sidebar="true"
      style={compact ? undefined : { width: `${width}px` }}
      className={`flex shrink-0 flex-col overflow-hidden bg-[var(--bg-sidebar)] ${layoutCls}`}
    >
      {onCollapse && (
        <div className="flex items-center justify-between border-b border-[var(--border-hairline)] px-2.5 py-1 text-2xs text-[var(--text-muted)]">
          <span>变更文件 ({files.length})</span>
          <button
            type="button"
            aria-label="折叠变更文件栏"
            title="折叠变更文件栏"
            onClick={onCollapse}
            className="rounded p-0.5 hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
          >
            <PanelIcon className="h-3 w-3" />
          </button>
        </div>
      )}
      <div className="min-h-0 flex-1 overflow-y-auto p-2">
        {files.map((file) => {
          const badge = STATUS_BADGE[file.status];
          const selected = selectedFileId === file.id;
          return (
            <button
              key={file.id}
              type="button"
              aria-current={selected ? "true" : undefined}
              title={file.path}
              onClick={() => onSelectFile(file.id)}
              className={`mb-1 flex w-full items-center justify-between gap-1.5 rounded-lg border px-2 py-1.5 text-left text-xs transition ${
                selected
                  ? "border-[var(--state-running)] bg-[var(--bg-elevated)] text-[var(--text-primary)]"
                  : "border-transparent text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
              }`}
            >
              <span
                className={`shrink-0 rounded px-1 py-0.5 font-mono text-3xs font-semibold ${badge.cls}`}
              >
                {badge.code}
              </span>
              <span className="min-w-0 flex-1 truncate font-mono text-2xs">{file.path}</span>
              <span className="shrink-0 font-mono text-3xs tabular-nums">
                <span className="text-[var(--state-completed)]">+{file.additions}</span>{" "}
                <span className="text-[var(--state-danger)]">-{file.deletions}</span>
              </span>
            </button>
          );
        })}
        {files.length === 0 && (
          <p className="p-3 text-center text-2xs text-[var(--text-muted)]">无改动文件</p>
        )}
      </div>
    </aside>
  );
}
