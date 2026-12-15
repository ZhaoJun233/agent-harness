import { useEffect, useRef, useState } from "react";
import type { IsolationMode, PermissionMode } from "../types/agentOs";

export interface PermissionModePopoverProps {
  readonly mode: PermissionMode;
  readonly isolationMode: IsolationMode;
  readonly disabled?: boolean;
  readonly onChange: (mode: PermissionMode) => void;
}

const MODE_OPTIONS: ReadonlyArray<{
  readonly id: PermissionMode;
  readonly label: string;
  readonly desc: string;
}> = [
  { id: "ask", label: "每次询问", desc: "所有写文件与高危命令均需人工确认" },
  { id: "accept_edits", label: "自动接受编辑", desc: "自动放行文件修改，命令执行仍需确认" },
  { id: "auto", label: "智能审批", desc: "安全检查命令自动放行，高危操作停靠审批" },
  {
    id: "full_access",
    label: "完全权限",
    desc: "跳过常规审批；永久保留 BLOCKED 毁灭命令硬阻断与路径沙箱（需隔离 Worktree）",
  },
];

function ShieldGlyph({ elevated }: { readonly elevated: boolean }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={`h-4 w-4 shrink-0 ${elevated ? "text-[var(--state-warning)]" : ""}`}
      aria-hidden="true"
    >
      <path d="M12 3 5 6v6c0 4.8 3 8.5 7 9.8 4-1.3 7-5 7-9.8V6l-7-3Z" />
      <path d="M12 8v4m0 3.2h.01" />
    </svg>
  );
}

export function PermissionModePopover(props: PermissionModePopoverProps) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const current = MODE_OPTIONS.find((item) => item.id === props.mode) ?? MODE_OPTIONS[2];

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent): void => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    <div ref={rootRef} className="relative">
      <button
        type="button"
        disabled={props.disabled}
        data-permission-shield="true"
        aria-label={`权限档位：${current?.label ?? props.mode}`}
        aria-expanded={open}
        title={`当前权限：${current?.label ?? props.mode}`}
        onClick={() => setOpen((v) => !v)}
        className={`ui-transition flex h-7 w-7 items-center justify-center rounded-lg ${
          props.mode === "full_access"
            ? "bg-amber-500/15 text-[var(--state-warning)]"
            : "text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
        } disabled:opacity-45`}
      >
        <ShieldGlyph elevated={props.mode === "full_access"} />
      </button>

      {open && (
        <div
          role="menu"
          data-permission-popover="true"
          className="absolute bottom-full left-0 z-40 mb-2 w-72 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-1.5 shadow-2xl"
        >
          <div className="px-2 py-1 text-3xs font-medium text-[var(--text-muted)]">
            安全策略与权限档位
          </div>
          {MODE_OPTIONS.map((opt) => {
            const selected = opt.id === props.mode;
            const blockedByIsolation =
              opt.id === "full_access" && props.isolationMode !== "worktree";
            return (
              <button
                key={opt.id}
                type="button"
                role="menuitemradio"
                aria-checked={selected}
                disabled={blockedByIsolation}
                data-permission-option={opt.id}
                onClick={() => {
                  props.onChange(opt.id);
                  setOpen(false);
                }}
                className={`ui-transition flex w-full flex-col rounded-lg px-2.5 py-1.5 text-left ${
                  selected
                    ? "bg-[var(--bg-card)] text-[var(--text-primary)]"
                    : "text-[var(--text-secondary)] hover:bg-[var(--bg-card)]/70 hover:text-[var(--text-primary)]"
                } disabled:cursor-not-allowed disabled:opacity-45`}
              >
                <span className="flex items-center justify-between text-xs font-medium">
                  <span>{opt.label}</span>
                  {selected && <span className="text-3xs text-[var(--state-running)]">当前</span>}
                </span>
                <span className="mt-0.5 text-3xs leading-snug text-[var(--text-muted)]">
                  {opt.desc}
                </span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
