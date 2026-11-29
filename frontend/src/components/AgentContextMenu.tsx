import { useEffect, useRef } from "react";
import { isSlotBusy } from "../hooks/useWorkbenchLayout";
import type { AgentSlotState } from "../types/protocol";

export interface AgentContextMenuState {
  readonly agentId: string;
  readonly x: number;
  readonly y: number;
}

export interface AgentContextMenuProps {
  readonly menu: AgentContextMenuState | null;
  readonly slot: AgentSlotState | null;
  readonly displayName: string;
  readonly hasAlias: boolean;
  readonly canStart: boolean;
  readonly onClose: () => void;
  readonly onFocus: (agentId: string) => void;
  readonly onRename: (agentId: string) => void;
  readonly onResetAlias: (agentId: string) => void;
  readonly onBrowseFiles: (slot: AgentSlotState) => void;
  readonly onInspectDiff: (slot: AgentSlotState) => void;
  readonly onStart: (agentId: string) => void;
  readonly onKill: (agentId: string) => void;
}

function clampPosition(x: number, y: number): { readonly left: number; readonly top: number } {
  const maxW = typeof window !== "undefined" ? window.innerWidth - 196 : x;
  const maxH = typeof window !== "undefined" ? window.innerHeight - 268 : y;
  return {
    left: Math.max(8, Math.min(x, maxW)),
    top: Math.max(8, Math.min(y, maxH)),
  };
}

export function AgentContextMenu(props: AgentContextMenuProps) {
  const { menu, slot, displayName, hasAlias, canStart, onClose } = props;
  const menuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!menu) return;
    const onDown = (e: MouseEvent): void => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) onClose();
    };
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    window.addEventListener("resize", onClose);
    window.addEventListener("scroll", onClose, true);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", onClose);
      window.removeEventListener("scroll", onClose, true);
    };
  }, [menu, onClose]);

  if (!menu || !slot) return null;

  const pos = clampPosition(menu.x, menu.y);
  const busy = isSlotBusy(slot);
  const canInspectDiff = Boolean(slot.worktree_id || slot.current_task_id);
  const itemCls =
    "flex w-full items-center justify-between rounded-md px-2.5 py-1.5 text-left text-xs text-[var(--text-primary)] hover:bg-[var(--bg-card)] disabled:cursor-not-allowed disabled:opacity-45";

  return (
    <div
      ref={menuRef}
      role="menu"
      style={{ left: `${pos.left}px`, top: `${pos.top}px` }}
      className="fixed z-50 w-48 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-1.5 shadow-2xl"
    >
      <div className="mb-1 truncate border-b border-[var(--border-hairline)] px-2.5 py-1 text-3xs font-semibold text-[var(--text-muted)]">
        {displayName} · {slot.agent_id}
      </div>
      <button
        type="button"
        role="menuitem"
        onClick={() => {
          props.onFocus(slot.agent_id);
          onClose();
        }}
        className={itemCls}
      >
        聚焦终端
      </button>
      <button
        type="button"
        role="menuitem"
        onClick={() => {
          props.onRename(slot.agent_id);
          onClose();
        }}
        className={itemCls}
      >
        <span>重命名 Agent</span>
        <span className="font-mono text-3xs text-[var(--text-muted)]">F2</span>
      </button>
      {hasAlias && (
        <button
          type="button"
          role="menuitem"
          onClick={() => {
            props.onResetAlias(slot.agent_id);
            onClose();
          }}
          className={itemCls}
        >
          恢复默认名称
        </button>
      )}
      <button
        type="button"
        role="menuitem"
        onClick={() => {
          props.onBrowseFiles(slot);
          onClose();
        }}
        className={itemCls}
      >
        浏览工作区文件
      </button>
      <button
        type="button"
        role="menuitem"
        disabled={!canInspectDiff}
        onClick={() => {
          props.onInspectDiff(slot);
          onClose();
        }}
        className={itemCls}
      >
        审查 Diff / 日志
      </button>
      <div className="my-1 border-t border-[var(--border-hairline)]" />
      {busy ? (
        <button
          type="button"
          role="menuitem"
          onClick={() => {
            props.onKill(slot.agent_id);
            onClose();
          }}
          className="flex w-full items-center rounded-md px-2.5 py-1.5 text-left text-xs font-medium text-[var(--state-danger)] hover:bg-[var(--cta-danger-bg)]"
        >
          强杀当前工位
        </button>
      ) : (
        <button
          type="button"
          role="menuitem"
          disabled={!canStart}
          onClick={() => {
            props.onStart(slot.agent_id);
            onClose();
          }}
          className={itemCls}
        >
          启动手动终端
        </button>
      )}
    </div>
  );
}
