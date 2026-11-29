import { useState } from "react";
import type { DiffLine, DiffLineKind, ParsedDiffFile } from "../types/diff";
import type { DiffFileStat } from "../types/protocol";
import { ChevronIcon, CopyIcon, TerminalIcon } from "./Icons";

export type SendDiffLineHandler = (
  filePath: string,
  lineNo: number | null,
  kind: DiffLineKind,
  content: string,
) => void;

interface DiffFileViewerProps {
  readonly files: readonly ParsedDiffFile[];
  readonly onSendLineToTerminal?: SendDiffLineHandler;
}

const LINE_PREFIX: Record<DiffLineKind, string> = {
  add: "+",
  del: "-",
  context: " ",
  meta: " ",
};

const FILE_STATUS_TAG: Record<
  DiffFileStat["status"],
  { readonly code: string; readonly cls: string }
> = {
  added: { code: "A", cls: "bg-emerald-500/15 text-[var(--state-completed)]" },
  modified: { code: "M", cls: "bg-sky-500/15 text-[var(--state-running)]" },
  deleted: { code: "D", cls: "bg-rose-500/15 text-[var(--state-danger)]" },
  renamed: { code: "R", cls: "bg-amber-500/15 text-[var(--state-warning)]" },
};

function lineStyle(kind: DiffLineKind): { readonly cls: string; readonly bg?: string } {
  if (kind === "add") return { cls: "text-[var(--text-primary)]", bg: "var(--diff-add-bg)" };
  if (kind === "del") return { cls: "text-[var(--text-primary)]", bg: "var(--diff-del-bg)" };
  if (kind === "meta") return { cls: "bg-[var(--bg-elevated)] text-[var(--text-muted)] italic" };
  return { cls: "text-[var(--text-secondary)]" };
}

export function fileAnchorId(fileId: string): string {
  return `diff-${fileId}`;
}

function DiffLineRow({
  filePath,
  line,
  onSendLineToTerminal,
}: {
  readonly filePath: string;
  readonly line: DiffLine;
  readonly onSendLineToTerminal?: SendDiffLineHandler;
}) {
  const visual = lineStyle(line.kind);
  const lineNo = line.newLine ?? line.oldLine;
  const lineLabel = lineNo ? ` 第 ${lineNo} 行` : "";
  return (
    <div
      style={visual.bg ? { backgroundColor: visual.bg } : undefined}
      className={`group flex items-center whitespace-pre ${visual.cls}`}
    >
      <span className="w-10 shrink-0 select-none border-r border-[var(--border-hairline)] pr-2 text-right text-2xs text-[var(--text-muted)] tabular-nums">
        {line.oldLine ?? ""}
      </span>
      <span className="w-10 shrink-0 select-none border-r border-[var(--border-hairline)] pr-2 text-right text-2xs text-[var(--text-muted)] tabular-nums">
        {line.newLine ?? ""}
      </span>
      <span className="w-4 shrink-0 select-none text-center">{LINE_PREFIX[line.kind]}</span>
      <span className="flex-1 pr-2">{line.content}</span>
      {onSendLineToTerminal && line.kind !== "meta" && (
        <button
          type="button"
          aria-label={`发送 ${filePath}${lineLabel} 到终端`}
          title="发送该行到聚焦终端"
          onClick={() => onSendLineToTerminal(filePath, lineNo, line.kind, line.content)}
          className="sticky right-2 ml-auto shrink-0 rounded border border-[var(--border-subtle)] bg-[var(--bg-chrome)] p-0.5 text-[var(--text-muted)] opacity-0 shadow-sm transition hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] focus-visible:opacity-100 group-hover:opacity-100"
        >
          <TerminalIcon className="h-2.5 w-2.5" />
        </button>
      )}
    </div>
  );
}

function SingleDiffCard({
  file,
  onSendLineToTerminal,
}: {
  readonly file: ParsedDiffFile;
  readonly onSendLineToTerminal?: SendDiffLineHandler;
}) {
  const [collapsed, setCollapsed] = useState(false);
  const [copied, setCopied] = useState(false);
  const statusTag = FILE_STATUS_TAG[file.status];

  const handleCopyPath = (): void => {
    void navigator.clipboard
      ?.writeText(file.path)
      .then(() => {
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1200);
      })
      .catch(() => {});
  };

  return (
    <div
      id={fileAnchorId(file.id)}
      className="overflow-hidden rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-card)]"
    >
      <div className="flex items-center justify-between gap-2 border-b border-[var(--border-hairline)] bg-[var(--bg-chrome)] px-3 py-1.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <button
            type="button"
            aria-label={collapsed ? `展开 ${file.path}` : `折叠 ${file.path}`}
            onClick={() => setCollapsed((prev) => !prev)}
            className="rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-elevated)]"
          >
            <ChevronIcon
              className={`h-3 w-3 transition-transform ${collapsed ? "" : "rotate-90"}`}
            />
          </button>
          <span
            className={`shrink-0 rounded px-1 py-0.5 font-mono text-3xs font-semibold ${statusTag.cls}`}
          >
            {statusTag.code}
          </span>
          <span className="truncate font-mono text-xs font-medium text-[var(--text-primary)]">
            {file.path}
          </span>
          <button
            type="button"
            title="复制文件路径"
            onClick={handleCopyPath}
            className="shrink-0 rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
          >
            <CopyIcon className="h-3 w-3" />
          </button>
          {copied && <span className="text-3xs text-[var(--state-completed)]">已复制</span>}
        </div>
        <div className="flex shrink-0 items-center gap-2 font-mono text-2xs tabular-nums">
          <span className="text-[var(--state-completed)]">+{file.additions}</span>
          <span className="text-[var(--state-danger)]">-{file.deletions}</span>
        </div>
      </div>

      {!collapsed &&
        (file.isBinary ? (
          <p className="px-4 py-3 text-xs text-[var(--text-muted)]">
            二进制文件，已跳过文本逐行展示。
          </p>
        ) : file.hunks.length === 0 ? (
          <p className="px-4 py-3 text-xs text-[var(--text-muted)]">空文件或仅权限元数据变更。</p>
        ) : (
          <div className="overflow-x-auto font-mono text-xs leading-5">
            <div className="w-max min-w-full">
              {file.hunks.map((hunk) => (
                <div key={hunk.id}>
                  <div className="border-y border-[var(--border-hairline)] bg-[var(--bg-elevated)] py-1 pl-24 pr-3 text-2xs text-[var(--state-running)]">
                    {hunk.header}
                  </div>
                  {hunk.lines.map((line) => (
                    <DiffLineRow
                      key={line.id}
                      filePath={file.path}
                      line={line}
                      onSendLineToTerminal={onSendLineToTerminal}
                    />
                  ))}
                </div>
              ))}
            </div>
          </div>
        ))}
    </div>
  );
}

export function DiffFileViewer({ files, onSendLineToTerminal }: DiffFileViewerProps) {
  if (files.length === 0) {
    return (
      <div className="flex h-full items-center justify-center p-8 text-xs text-[var(--text-muted)]">
        当前隔离区相对基准提交暂无代码变更。
      </div>
    );
  }

  return (
    <div className="space-y-3 p-3">
      {files.map((file) => (
        <SingleDiffCard key={file.id} file={file} onSendLineToTerminal={onSendLineToTerminal} />
      ))}
    </div>
  );
}
