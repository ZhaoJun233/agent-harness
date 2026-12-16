import { useEffect, useMemo, useRef, useState } from "react";
import { buildCommandPaletteItems, type CommandBuilderInput } from "../hooks/commandPaletteItems";
import { isImeComposingKeyEvent, useEscapeLayer } from "../hooks/useKeymap";

export interface CommandPaletteProps extends CommandBuilderInput {
  readonly open: boolean;
  readonly onClose: () => void;
}

export function CommandPalette(props: CommandPaletteProps) {
  useEscapeLayer(props.open, props.onClose, undefined, 4);
  const [query, setQuery] = useState("");
  const [selectedIdx, setSelectedIdx] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const items = useMemo(() => buildCommandPaletteItems(props), [props]);
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return items;
    return items.filter(
      (item) =>
        item.title.toLowerCase().includes(q) ||
        item.group.toLowerCase().includes(q) ||
        (item.subtitle?.toLowerCase().includes(q) ?? false),
    );
  }, [items, query]);

  useEffect(() => {
    if (!props.open) return;
    setQuery("");
    setSelectedIdx(0);
    inputRef.current?.focus();
  }, [props.open]);

  if (!props.open) return null;

  const activeIdx = filtered.length === 0 ? 0 : Math.min(selectedIdx, filtered.length - 1);
  const executeAt = (idx: number): void => {
    const target = filtered[idx];
    if (!target) return;
    props.onClose();
    target.run();
  };

  return (
    <div
      data-command-palette="true"
      className="fixed inset-0 z-50 flex items-start justify-center pt-20 p-4 backdrop-blur-xs"
      style={{ backgroundColor: "var(--overlay-scrim)" }}
    >
      <button
        type="button"
        tabIndex={-1}
        aria-label="关闭命令面板"
        onClick={props.onClose}
        className="fixed inset-0 cursor-default bg-transparent"
      />
      <div
        role="dialog"
        aria-modal="true"
        aria-label="全局命令面板"
        className="relative z-10 w-full max-w-lg overflow-hidden rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-card)] shadow-2xl"
      >
        <div className="border-b border-[var(--border-hairline)] px-3.5 py-2.5">
          <input
            ref={inputRef}
            type="text"
            aria-label="搜索命令、会话、工作区或 Skill"
            placeholder="输入命令、会话、工作区或共享 Skill..."
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setSelectedIdx(0);
            }}
            onKeyDown={(e) => {
              if (isImeComposingKeyEvent(e)) return;
              if (e.key === "ArrowDown" && filtered.length > 0) {
                e.preventDefault();
                setSelectedIdx((i) => (i + 1) % filtered.length);
              } else if (e.key === "ArrowUp" && filtered.length > 0) {
                e.preventDefault();
                setSelectedIdx((i) => (i - 1 + filtered.length) % filtered.length);
              } else if (e.key === "Enter" && filtered.length > 0) {
                e.preventDefault();
                executeAt(activeIdx);
              }
            }}
            className="w-full bg-transparent text-sm text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none"
          />
        </div>

        <div role="listbox" aria-label="命令结果列表" className="max-h-72 overflow-y-auto p-1.5">
          {filtered.length === 0 ? (
            <div className="px-3 py-6 text-center text-xs text-[var(--text-muted)]">无匹配命令</div>
          ) : (
            filtered.map((item, idx) => {
              const selected = idx === activeIdx;
              return (
                <button
                  key={item.id}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  data-command-item={item.id}
                  onMouseEnter={() => setSelectedIdx(idx)}
                  onClick={() => executeAt(idx)}
                  className={`ui-transition flex w-full items-center justify-between gap-3 rounded-lg px-3 py-2 text-left text-xs ${
                    selected
                      ? "bg-[var(--bg-elevated)] text-[var(--text-primary)]"
                      : "text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)]/60"
                  }`}
                >
                  <span className="min-w-0 flex-1">
                    <span className="mr-2 rounded bg-[var(--bg-canvas)] px-1.5 py-0.5 text-3xs text-[var(--text-muted)]">
                      {item.group}
                    </span>
                    <span className="font-medium text-[var(--text-primary)]">{item.title}</span>
                    {item.subtitle && (
                      <span className="ml-2 truncate text-3xs text-[var(--text-muted)]">
                        {item.subtitle}
                      </span>
                    )}
                  </span>
                  {item.shortcut && (
                    <kbd className="shrink-0 rounded border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-1.5 py-0.5 font-mono text-3xs text-[var(--text-muted)]">
                      {item.shortcut}
                    </kbd>
                  )}
                </button>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}
