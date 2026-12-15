import { useEffect, useRef, useState } from "react";
import type { SkillSummary } from "../types/agentOs";
import { CloseIcon, PlusIcon } from "./Icons";

export interface ComposerPlusMenuProps {
  readonly skills: readonly SkillSummary[];
  readonly referenceDirs: readonly string[];
  readonly disabled?: boolean;
  readonly onInsertToken: (token: string) => void;
  readonly onAddReferenceDir: (dir: string) => void;
  readonly onRemoveReferenceDir: (dir: string) => void;
}

export function ComposerPlusMenu(props: ComposerPlusMenuProps) {
  const [open, setOpen] = useState(false);
  const [dirInput, setDirInput] = useState("");
  const rootRef = useRef<HTMLDivElement | null>(null);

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

  const addDir = (): void => {
    const trimmed = dirInput.trim();
    if (!trimmed) return;
    props.onAddReferenceDir(trimmed);
    setDirInput("");
  };

  return (
    <div ref={rootRef} className="relative">
      <button
        type="button"
        disabled={props.disabled}
        data-composer-plus="true"
        aria-label="添加引用、参考目录或共享 Skill"
        aria-expanded={open}
        title="添加 @引用 / 只读参考目录 / 共享 Skills"
        onClick={() => setOpen((v) => !v)}
        className="ui-transition flex h-7 w-7 items-center justify-center rounded-lg text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] disabled:opacity-45"
      >
        <PlusIcon className="h-4 w-4" />
      </button>

      {open && (
        <div
          role="menu"
          data-composer-plus-menu="true"
          className="absolute bottom-full left-0 z-40 mb-2 w-76 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-2 shadow-2xl"
        >
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              props.onInsertToken("@");
              setOpen(false);
            }}
            className="ui-transition flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-left text-xs text-[var(--text-primary)] hover:bg-[var(--bg-card)]"
          >
            <span>插入 @文件引用</span>
            <span className="font-mono text-3xs text-[var(--text-muted)]">@path</span>
          </button>

          <div className="mt-1.5 border-t border-[var(--border-hairline)] pt-1.5">
            <div className="px-1.5 pb-1 text-3xs font-medium text-[var(--text-muted)]">
              只读参考目录（最多 8 个）
            </div>
            <div className="flex items-center gap-1 px-1">
              <input
                type="text"
                aria-label="输入只读参考目录路径"
                placeholder="输入外部参考目录绝对路径..."
                value={dirInput}
                onChange={(e) => setDirInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    addDir();
                  }
                }}
                className="min-w-0 flex-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 py-1 text-2xs text-[var(--text-primary)] focus:outline-none"
              />
              <button
                type="button"
                disabled={!dirInput.trim() || props.referenceDirs.length >= 8}
                onClick={addDir}
                className="rounded-md bg-[var(--bg-card)] px-2 py-1 text-3xs font-medium text-[var(--text-primary)] hover:opacity-90 disabled:opacity-40"
              >
                添加
              </button>
            </div>
            {props.referenceDirs.length > 0 && (
              <ul className="mt-1.5 space-y-0.5 px-1">
                {props.referenceDirs.map((dir) => (
                  <li
                    key={dir}
                    className="flex items-center justify-between gap-1 rounded bg-[var(--bg-canvas)]/70 px-2 py-0.5 font-mono text-3xs text-[var(--text-secondary)]"
                  >
                    <span className="truncate">{dir}</span>
                    <button
                      type="button"
                      aria-label={`移除参考目录 ${dir}`}
                      onClick={() => props.onRemoveReferenceDir(dir)}
                      className="text-[var(--text-muted)] hover:text-[var(--state-danger)]"
                    >
                      <CloseIcon className="h-2.5 w-2.5" />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div className="mt-1.5 border-t border-[var(--border-hairline)] pt-1.5">
            <div className="px-1.5 pb-1 text-3xs font-medium text-[var(--text-muted)]">
              共享 Skills（渐进式披露 · {props.skills.length}）
            </div>
            {props.skills.length === 0 ? (
              <p className="px-2 py-1 text-3xs text-[var(--text-muted)]">暂无已发现的共享 Skill</p>
            ) : (
              <div className="max-h-32 space-y-0.5 overflow-y-auto">
                {props.skills.map((skill) => (
                  <button
                    key={skill.id}
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      props.onInsertToken(`[skill:${skill.id}] `);
                      setOpen(false);
                    }}
                    className="ui-transition flex w-full flex-col rounded-lg px-2 py-1 text-left hover:bg-[var(--bg-card)]"
                  >
                    <span className="flex items-center justify-between text-2xs font-medium text-[var(--text-primary)]">
                      <span>{skill.name}</span>
                      <span className="font-mono text-3xs text-[var(--text-muted)]">
                        {skill.scope}
                      </span>
                    </span>
                    <span className="truncate text-3xs text-[var(--text-muted)]">
                      {skill.trigger_summary}
                    </span>
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
