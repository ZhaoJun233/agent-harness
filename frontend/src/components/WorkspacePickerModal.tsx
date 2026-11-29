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

async function confirmWorkspaceSelection(opts: {
  readonly data: DirectoryBrowseResponse | null;
  readonly typed: string;
  readonly loadPath: (target?: string) => Promise<DirectoryBrowseResponse | null>;
  readonly onSelect: (repoRoot: string) => Promise<void>;
}): Promise<void> {
  const currentPath = opts.data?.current_path ?? "";
  if (opts.typed && opts.typed !== currentPath) {
    const resolved = await opts.loadPath(opts.typed);
    if (!resolved) return;
    await opts.onSelect(resolved.current_path);
    return;
  }
  if (opts.data) await opts.onSelect(opts.data.current_path);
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
  const [localError, setLocalError] = useState<string | null>(null);
  const reqSeqRef = useRef(0);
  const submitLockRef = useRef(false);
  const wasOpenRef = useRef(false);

  const loadPath = useCallback(
    async (target?: string): Promise<DirectoryBrowseResponse | null> => {
      const seq = ++reqSeqRef.current;
      setLoading(true);
      setLocalError(null);
      const res = await onBrowse(target);
      if (seq !== reqSeqRef.current) return null;
      setLoading(false);
      if (res) {
        setData(res);
        setPathInput(res.current_path);
        return res;
      }
      setLocalError(target ? `无法访问目录：${target}` : "无法读取目录");
      return null;
    },
    [onBrowse],
  );

  useEffect(() => {
    if (open && !wasOpenRef.current) {
      wasOpenRef.current = true;
      submitLockRef.current = false;
      setLocalError(null);
      void loadPath(initialPath);
    } else if (!open && wasOpenRef.current) {
      wasOpenRef.current = false;
      reqSeqRef.current += 1;
      submitLockRef.current = false;
      setLoading(false);
    }
  }, [initialPath, loadPath, open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === "Escape" && !switching && !e.isComposing && e.keyCode !== 229) onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose, open, switching]);

  const handleConfirmSelect = useCallback(async (): Promise<void> => {
    if (switching || loading || submitLockRef.current) return;
    submitLockRef.current = true;
    try {
      await confirmWorkspaceSelection({
        data,
        typed: pathInput.trim(),
        loadPath,
        onSelect,
      });
    } finally {
      submitLockRef.current = false;
    }
  }, [data, loadPath, loading, onSelect, pathInput, switching]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 backdrop-blur-xs"
      style={{ backgroundColor: "var(--overlay-scrim)" }}
    >
      <div className="flex max-h-[82vh] w-full max-w-2xl flex-col rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-card)] shadow-2xl">
        <div className="flex items-center justify-between border-b border-[var(--border-hairline)] px-5 py-3.5">
          <h2 className="text-sm font-semibold text-[var(--text-primary)]">选择工作区目录</h2>
          <button
            type="button"
            disabled={switching}
            onClick={onClose}
            className="rounded-md px-2 py-1 text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] disabled:opacity-40"
          >
            关闭
          </button>
        </div>

        <div className="space-y-3 border-b border-[var(--border-hairline)] px-5 py-3">
          {data && data.drives.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-xs text-[var(--text-secondary)]">磁盘：</span>
              {data.drives.map((drive) => (
                <button
                  key={drive}
                  type="button"
                  disabled={loading || switching}
                  onClick={() => void loadPath(drive)}
                  className="rounded border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 py-0.5 text-xs text-[var(--text-primary)] hover:border-[var(--state-running)] disabled:opacity-40"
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
              className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-1.5 text-xs text-[var(--text-primary)] hover:opacity-90 disabled:opacity-40"
            >
              上级
            </button>
            <input
              type="text"
              aria-label="目录路径"
              value={pathInput}
              disabled={switching}
              onChange={(e) => {
                setPathInput(e.target.value);
                if (localError) setLocalError(null);
              }}
              className="flex-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-1.5 text-xs text-[var(--text-primary)] disabled:opacity-50"
            />
            <button
              type="submit"
              disabled={loading || switching}
              className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:opacity-90 disabled:opacity-40"
            >
              跳转
            </button>
          </form>
          {localError && <p className="text-2xs text-[var(--state-danger)]">{localError}</p>}
        </div>

        <div className="min-h-60 flex-1 overflow-y-auto px-3 py-2">
          {loading ? (
            <p className="p-4 text-center text-xs text-[var(--text-secondary)]">正在扫描目录...</p>
          ) : (
            <div className="space-y-1">
              {(data?.entries ?? []).map((entry) => (
                <button
                  key={entry.path}
                  type="button"
                  disabled={switching}
                  onClick={() => void loadPath(entry.path)}
                  className="flex w-full items-center justify-between rounded-lg px-3 py-2 text-left text-xs text-[var(--text-primary)] transition hover:bg-[var(--bg-elevated)] disabled:opacity-50"
                >
                  <span className="truncate font-mono">{entry.name}</span>
                  {entry.is_git_repo && (
                    <span className="ml-2 shrink-0 rounded bg-emerald-500/15 px-1.5 py-0.5 text-3xs font-medium text-[var(--state-completed)]">
                      Git
                    </span>
                  )}
                </button>
              ))}
              {data && data.entries.length === 0 && (
                <p className="p-4 text-center text-xs text-[var(--text-muted)]">
                  当前目录下没有子文件夹
                </p>
              )}
            </div>
          )}
        </div>

        <div className="flex items-center justify-between border-t border-[var(--border-hairline)] px-5 py-3">
          <span className="truncate text-xs text-[var(--text-secondary)]">
            {data?.current_path ?? ""}
          </span>
          <button
            type="button"
            disabled={(!data && pathInput.trim().length === 0) || loading || switching}
            onClick={() => void handleConfirmSelect()}
            className="ml-3 shrink-0 rounded-lg bg-[var(--cta-primary-bg)] px-4 py-1.5 text-xs font-semibold text-[var(--cta-primary-fg)] hover:opacity-90 disabled:opacity-40"
          >
            {switching ? "打开中..." : "选择当前目录"}
          </button>
        </div>
      </div>
    </div>
  );
}
