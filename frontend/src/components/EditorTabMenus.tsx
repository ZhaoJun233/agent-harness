import { useEffect, useRef } from "react";
import type { EditorBatchCloseMode, EditorTab } from "../hooks/editorTabsState";

const fileBasename = (relPath: string): string => relPath.split("/").pop() || relPath;

export function formatConfirmPrompt(pendingTabs: readonly EditorTab[]): string {
  const first = pendingTabs[0];
  if (!first) return "";
  const firstName = fileBasename(first.relPath);
  if (pendingTabs.length === 1) return `放弃 ${firstName} 的未保存修改？`;
  return `放弃 ${pendingTabs.length} 个文件的未保存修改（含 ${firstName}）？`;
}

export function EditorBatchMenu({
  hasAnchor,
  includeSelf,
  onSelectMode,
  onCloseSelf,
  onDismiss,
}: {
  readonly hasAnchor: boolean;
  readonly includeSelf: boolean;
  readonly onSelectMode: (mode: EditorBatchCloseMode) => void;
  readonly onCloseSelf: () => void;
  readonly onDismiss: () => void;
}) {
  const menuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const onPointerDown = (e: PointerEvent): void => {
      if (menuRef.current && e.target instanceof Node && !menuRef.current.contains(e.target)) {
        onDismiss();
      }
    };
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      onDismiss();
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [onDismiss]);

  const itemCls =
    "flex w-full items-center rounded px-2.5 py-1 text-left text-2xs text-[var(--text-primary)] hover:bg-[var(--bg-elevated)] disabled:cursor-not-allowed disabled:opacity-45";

  return (
    <div
      ref={menuRef}
      role="menu"
      data-editor-batch-menu="true"
      className="absolute right-0 top-7 z-30 min-w-28 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-card)] p-1 shadow-lg"
    >
      {includeSelf && (
        <button type="button" role="menuitem" onClick={onCloseSelf} className={itemCls}>
          关闭此标签
        </button>
      )}
      <button
        type="button"
        role="menuitem"
        disabled={!hasAnchor}
        onClick={() => onSelectMode("others")}
        className={itemCls}
      >
        关闭其他
      </button>
      <button
        type="button"
        role="menuitem"
        disabled={!hasAnchor}
        onClick={() => onSelectMode("right")}
        className={itemCls}
      >
        关闭右侧
      </button>
      <button type="button" role="menuitem" onClick={() => onSelectMode("all")} className={itemCls}>
        关闭全部
      </button>
    </div>
  );
}

export function EditorDirtyConfirmBar({
  pendingTabs,
  onConfirm,
  onCancel,
}: {
  readonly pendingTabs: readonly EditorTab[];
  readonly onConfirm: () => void;
  readonly onCancel: () => void;
}) {
  if (pendingTabs.length === 0) return null;
  return (
    <div
      role="alert"
      className="flex flex-wrap items-center justify-between gap-2 border-t border-amber-500/30 bg-amber-500/10 px-3 py-1 text-2xs text-[var(--state-warning)]"
    >
      <span>{formatConfirmPrompt(pendingTabs)}</span>
      <div className="flex items-center gap-1.5">
        <button
          type="button"
          disabled={pendingTabs.every((t) => t.saving)}
          onClick={onConfirm}
          className="rounded border border-rose-500/40 bg-[var(--cta-danger-bg)] px-2 py-0.5 text-3xs font-medium text-[var(--state-danger)] hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
        >
          确认
        </button>
        <button
          type="button"
          onClick={onCancel}
          className="rounded border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 py-0.5 text-3xs text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)]"
        >
          取消
        </button>
      </div>
    </div>
  );
}
