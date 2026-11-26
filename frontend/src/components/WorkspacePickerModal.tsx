import { useCallback, useEffect, useRef, useState } from "react";
import type { DirectoryBrowseResponse } from "../types/requests";

interface WorkspacePickerModalProps {
  readonly open: boolean;
  readonly initialPath?: string;
  readonly switching: boolean;
  readonly onBrowse: (path?: string) => Promise<DirectoryBrowseResponse | null>;
  readonly onSelect: (repoRoot: string) => Promise<void>;
  readonly onClose: () => void;
}

export function WorkspacePickerModal({
  open,
  initialPath,
  switching,
  onBrowse,
  onSelect,
  onClose,
}: WorkspacePickerModalProps) {
  const [data, setData] = useState<DirectoryBrowseResponse | null>(null);
  const [pathInput, setPathInput] = useState("");
  const [loading, setLoading] = useState(false);
  const reqSeqRef = useRef(0);
  const wasOpenRef = useRef(false);

  const loadPath = useCallback(
    async (target?: string): Promise<void> => {
      const seq = ++reqSeqRef.current;
      setLoading(true);
      const res = await onBrowse(target);
      if (seq !== reqSeqRef.current) return;
      setLoading(false);
      if (res) {
        setData(res);
        setPathInput(res.current_path);
      }
    },
    [onBrowse],
  );

  useEffect(() => {
    if (open && !wasOpenRef.current) {
      wasOpenRef.current = true;
      void loadPath(initialPath);
    } else if (!open && wasOpenRef.current) {
      wasOpenRef.current = false;
      reqSeqRef.current += 1;
      setLoading(false);
    }
  }, [initialPath, loadPath, open]);

  if (!open) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-xs">
      <div className="flex max-h-[82vh] w-full max-w-2xl flex-col rounded-2xl border border-slate-700 bg-slate-900 shadow-2xl">
        <div className="flex items-center justify-between border-b border-slate-800 px-5 py-3.5">
          <h2 className="text-sm font-semibold text-slate-100">选择工作区目录</h2>
          <button
            type="button"
            disabled={switching}
            onClick={onClose}
            className="rounded-md px-2 py-1 text-xs text-slate-400 hover:bg-slate-800 hover:text-white disabled:opacity-40"
          >
            关闭
          </button>
        </div>

        <div className="space-y-3 border-b border-slate-800 px-5 py-3">
          {data && data.drives.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-xs text-slate-400">磁盘：</span>
              {data.drives.map((drive) => (
                <button
                  key={drive}
                  type="button"
                  disabled={loading || switching}
                  onClick={() => void loadPath(drive)}
                  className="rounded border border-slate-700 bg-slate-950 px-2 py-0.5 text-xs text-slate-200 hover:border-sky-500 disabled:opacity-40"
                >
                  {drive}
                </button>
              ))}
            </div>
          )}

          <form
            className="flex gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              void loadPath(pathInput);
            }}
          >
            <button
              type="button"
              disabled={!data?.parent_path || loading || switching}
              onClick={() => {
                if (data?.parent_path) void loadPath(data.parent_path);
              }}
              className="rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs text-slate-200 hover:bg-slate-700 disabled:opacity-40"
            >
              上级
            </button>
            <input
              type="text"
              aria-label="目录路径"
              value={pathInput}
              disabled={switching}
              onChange={(e) => setPathInput(e.target.value)}
              className="flex-1 rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs text-slate-100 focus:border-sky-500 focus:outline-none disabled:opacity-50"
            />
            <button
              type="submit"
              disabled={loading || switching}
              className="rounded-lg bg-slate-700 px-3 py-1.5 text-xs font-medium text-slate-100 hover:bg-slate-600 disabled:opacity-40"
            >
              跳转
            </button>
          </form>
        </div>

        <div className="min-h-60 flex-1 overflow-y-auto px-3 py-2">
          {loading ? (
            <p className="p-4 text-center text-xs text-slate-400">正在扫描目录...</p>
          ) : (
            <div className="space-y-1">
              {(data?.entries ?? []).map((entry) => (
                <button
                  key={entry.path}
                  type="button"
                  disabled={switching}
                  onClick={() => void loadPath(entry.path)}
                  className="flex w-full items-center justify-between rounded-lg px-3 py-2 text-left text-xs text-slate-200 transition hover:bg-slate-800 disabled:opacity-50"
                >
                  <span className="truncate font-mono">{entry.name}</span>
                  {entry.is_git_repo && (
                    <span className="ml-2 shrink-0 rounded bg-emerald-500/20 px-1.5 py-0.5 text-[10px] font-medium text-emerald-300">
                      Git
                    </span>
                  )}
                </button>
              ))}
              {data && data.entries.length === 0 && (
                <p className="p-4 text-center text-xs text-slate-500">当前目录下没有子文件夹</p>
              )}
            </div>
          )}
        </div>

        <div className="flex items-center justify-between border-t border-slate-800 px-5 py-3">
          <span className="truncate text-xs text-slate-400">{data?.current_path ?? ""}</span>
          <button
            type="button"
            disabled={!data || loading || switching}
            onClick={() => {
              if (data) void onSelect(data.current_path);
            }}
            className="ml-3 shrink-0 rounded-lg bg-sky-600 px-4 py-1.5 text-xs font-semibold text-white hover:bg-sky-500 disabled:opacity-50"
          >
            {switching ? "切换中..." : "选择当前目录"}
          </button>
        </div>
      </div>
    </div>
  );
}
