import type { DiffLineKind, ParsedDiffFile } from "../types/diff";

interface DiffFileViewerProps {
  readonly files: readonly ParsedDiffFile[];
}

const LINE_ROW_CLASS: Record<DiffLineKind, string> = {
  add: "bg-emerald-950/45 text-emerald-200",
  del: "bg-rose-950/45 text-rose-200",
  context: "text-slate-300",
  meta: "bg-slate-900/60 text-slate-400 italic",
};

const LINE_PREFIX: Record<DiffLineKind, string> = {
  add: "+",
  del: "-",
  context: " ",
  meta: " ",
};

export function fileAnchorId(path: string): string {
  return `diff-file-${encodeURIComponent(path)}`;
}

export function DiffFileViewer({ files }: DiffFileViewerProps) {
  if (files.length === 0) {
    return (
      <div className="flex h-full items-center justify-center p-8 text-xs text-slate-500">
        当前隔离区相对基准提交暂无代码变更。
      </div>
    );
  }

  return (
    <div className="space-y-4 p-4">
      {files.map((file) => (
        <div
          key={file.path}
          id={fileAnchorId(file.path)}
          className="overflow-hidden rounded-xl border border-slate-800 bg-slate-950"
        >
          <div className="flex items-center justify-between border-b border-slate-800 bg-slate-900 px-3.5 py-2">
            <span className="truncate font-mono text-xs font-medium text-slate-100">
              {file.path}
            </span>
            <div className="ml-2 flex shrink-0 items-center gap-2 text-[11px] font-mono">
              <span className="text-emerald-400">+{file.additions}</span>
              <span className="text-rose-400">-{file.deletions}</span>
            </div>
          </div>

          {file.isBinary ? (
            <p className="px-4 py-3 text-xs text-slate-400">二进制文件，已跳过文本逐行展示。</p>
          ) : file.hunks.length === 0 ? (
            <p className="px-4 py-3 text-xs text-slate-500">空文件或仅权限元数据变更。</p>
          ) : (
            <div className="overflow-x-auto font-mono text-[12px] leading-5">
              {file.hunks.map((hunk) => (
                <div key={`${file.path}:${hunk.header}`}>
                  <div className="border-y border-slate-800/80 bg-slate-900/60 px-3 py-1 text-[11px] text-sky-300">
                    {hunk.header}
                  </div>
                  {hunk.lines.map((line) => (
                    <div
                      key={`${file.path}:${hunk.header}:${line.kind}:${line.oldLine ?? "n"}-${line.newLine ?? "n"}`}
                      className={`flex whitespace-pre ${LINE_ROW_CLASS[line.kind]}`}
                    >
                      <span className="w-11 shrink-0 select-none border-r border-slate-800/70 pr-2 text-right text-[11px] text-slate-500">
                        {line.oldLine ?? ""}
                      </span>
                      <span className="w-11 shrink-0 select-none border-r border-slate-800/70 pr-2 text-right text-[11px] text-slate-500">
                        {line.newLine ?? ""}
                      </span>
                      <span className="w-5 shrink-0 select-none text-center">
                        {LINE_PREFIX[line.kind]}
                      </span>
                      <span className="flex-1 pr-4">{line.content}</span>
                    </div>
                  ))}
                </div>
              ))}
            </div>
          )}
        </div>
      ))}
    </div>
  );
}
