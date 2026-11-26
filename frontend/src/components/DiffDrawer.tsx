import { type DiffDrawerTarget, type DrawerTab, useWorktreeDiff } from "../hooks/useWorktreeDiff";
import type { ParsedDiffFile } from "../types/diff";
import { DiffFileViewer, fileAnchorId } from "./DiffFileViewer";

interface DiffDrawerBodyProps {
  readonly loading: boolean;
  readonly activeTab: DrawerTab;
  readonly parsedFiles: readonly ParsedDiffFile[];
  readonly logText: string;
  readonly onJumpToFile: (path: string) => void;
}

function DiffDrawerBody({
  loading,
  activeTab,
  parsedFiles,
  logText,
  onJumpToFile,
}: DiffDrawerBodyProps) {
  if (loading) {
    return (
      <div className="flex flex-1 items-center justify-center text-xs text-slate-400">
        正在加载...
      </div>
    );
  }
  if (activeTab === "log") {
    return (
      <pre className="flex-1 overflow-auto bg-slate-950 p-4 font-mono text-xs leading-relaxed text-slate-200 whitespace-pre-wrap">
        {logText || "暂无运行日志记录。"}
      </pre>
    );
  }
  return (
    <>
      <aside className="w-64 shrink-0 overflow-y-auto border-r border-slate-800 bg-slate-950/60 p-2.5">
        {parsedFiles.map((file) => (
          <button
            key={file.id}
            type="button"
            onClick={() => onJumpToFile(file.id)}
            className="mb-1 flex w-full items-center justify-between rounded-lg px-2.5 py-2 text-left text-xs text-slate-300 hover:bg-slate-800"
          >
            <span className="truncate font-mono text-[11px]">{file.path}</span>
            <span className="ml-2 shrink-0 font-mono text-[10px]">
              <span className="text-emerald-400">+{file.additions}</span>{" "}
              <span className="text-rose-400">-{file.deletions}</span>
            </span>
          </button>
        ))}
        {parsedFiles.length === 0 && <p className="p-3 text-xs text-slate-500">无改动文件</p>}
      </aside>
      <div className="flex-1 overflow-y-auto bg-slate-950/40">
        <DiffFileViewer files={parsedFiles} />
      </div>
    </>
  );
}

interface DiffDrawerProps {
  readonly target: DiffDrawerTarget | null;
  readonly onClose: () => void;
  readonly onMutated: () => Promise<void>;
}

function formatDrawerSubtitle(
  activeWorktreeId: string | null,
  taskId: string | null,
  baseCommit: string | null,
): string {
  const scope = activeWorktreeId
    ? `Worktree: ${activeWorktreeId}`
    : taskId
      ? "无隔离区（仅日志）"
      : "无隔离区";
  return baseCommit ? `${scope} · Base ${baseCommit.slice(0, 7)}` : scope;
}

export function DiffDrawer({ target, onClose, onMutated }: DiffDrawerProps) {
  const {
    activeWorktreeId,
    activeTab,
    setActiveTab,
    parsedFiles,
    baseCommit,
    logText,
    loading,
    actionBusy,
    feedback,
    reload,
    mergeWorktree,
    removeWorktree,
  } = useWorktreeDiff(target, onMutated);

  if (!target) return null;

  const jumpToFile = (path: string): void => {
    setActiveTab("diff");
    document.getElementById(fileAnchorId(path))?.scrollIntoView({ behavior: "smooth" });
  };

  return (
    <div className="fixed inset-0 z-40 flex justify-end bg-black/60 backdrop-blur-xs">
      <div className="flex h-full w-full max-w-5xl flex-col border-l border-slate-800 bg-slate-900 shadow-2xl">
        <div className="flex items-center justify-between border-b border-slate-800 px-5 py-3.5">
          <div className="min-w-0">
            <h2 className="truncate text-sm font-semibold text-slate-100">{target.title}</h2>
            <p className="mt-0.5 font-mono text-[11px] text-slate-400">
              {formatDrawerSubtitle(activeWorktreeId, target.taskId, baseCommit)}
            </p>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={reload}
              disabled={loading || actionBusy}
              className="rounded-lg border border-slate-700 bg-slate-800 px-3 py-1 text-xs text-slate-200 hover:bg-slate-700 disabled:opacity-40"
            >
              刷新
            </button>
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg px-3 py-1 text-xs text-slate-400 hover:bg-slate-800 hover:text-white"
            >
              关闭
            </button>
          </div>
        </div>

        <div className="flex items-center gap-2 border-b border-slate-800 px-5 py-2">
          <button
            type="button"
            disabled={!activeWorktreeId}
            onClick={() => setActiveTab("diff")}
            className={`rounded-lg px-3 py-1.5 text-xs font-medium transition ${
              activeTab === "diff"
                ? "bg-sky-600/25 text-sky-200"
                : "text-slate-400 hover:bg-slate-800"
            } disabled:cursor-not-allowed disabled:opacity-40`}
          >
            代码变更 ({parsedFiles.length})
          </button>
          <button
            type="button"
            disabled={!target.taskId}
            onClick={() => setActiveTab("log")}
            className={`rounded-lg px-3 py-1.5 text-xs font-medium transition ${
              activeTab === "log"
                ? "bg-sky-600/25 text-sky-200"
                : "text-slate-400 hover:bg-slate-800"
            } disabled:cursor-not-allowed disabled:opacity-40`}
          >
            完整运行日志
          </button>
        </div>

        {feedback && (
          <div
            className={`border-b px-5 py-2 text-xs ${
              feedback.ok
                ? "border-emerald-500/30 bg-emerald-950/40 text-emerald-200"
                : "border-rose-500/30 bg-rose-950/40 text-rose-200"
            }`}
          >
            {feedback.text}
          </div>
        )}

        <div className="flex min-h-0 flex-1 overflow-hidden">
          <DiffDrawerBody
            loading={loading}
            activeTab={activeTab}
            parsedFiles={parsedFiles}
            logText={logText}
            onJumpToFile={jumpToFile}
          />
        </div>

        {activeWorktreeId && (
          <div className="flex items-center justify-end gap-2.5 border-t border-slate-800 px-5 py-3">
            <button
              type="button"
              disabled={loading || actionBusy}
              onClick={() => void removeWorktree()}
              className="rounded-lg border border-rose-500/40 bg-rose-500/15 px-3.5 py-1.5 text-xs font-medium text-rose-200 hover:bg-rose-500/25 disabled:opacity-50"
            >
              清理隔离区
            </button>
            <button
              type="button"
              disabled={loading || actionBusy}
              onClick={() => void mergeWorktree()}
              className="rounded-lg bg-emerald-600 px-4 py-1.5 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-50"
            >
              合并回当前分支
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
