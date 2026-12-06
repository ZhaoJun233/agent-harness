import { useEffect, useRef, useState } from "react";
import type { ThemePreferenceState } from "../hooks/useThemePreference";
import type { ThemeMode } from "../types/terminalThemes";
import { MonitorIcon, MoonIcon, RefreshIcon, SunIcon, TerminalIcon } from "./Icons";

export interface AppearanceMenuProps {
  readonly theme: ThemePreferenceState;
  readonly onResetLayout?: () => void;
}

const THEME_MODES: ReadonlyArray<{
  readonly id: ThemeMode;
  readonly label: string;
  readonly ariaLabel: string;
}> = [
  { id: "dark", label: "深色", ariaLabel: "切换至深色主题" },
  { id: "light", label: "浅色", ariaLabel: "切换至浅色主题" },
  { id: "system", label: "跟随系统", ariaLabel: "切换至系统主题" },
];

function ThemeModeGlyph({ mode }: { readonly mode: ThemeMode }) {
  if (mode === "light") return <SunIcon className="h-3.5 w-3.5" />;
  if (mode === "system") return <MonitorIcon className="h-3.5 w-3.5" />;
  return <MoonIcon className="h-3.5 w-3.5" />;
}

export function AppearanceMenu({ theme, onResetLayout }: AppearanceMenuProps) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent): void => {
      if (rootRef.current && e.target instanceof Node && !rootRef.current.contains(e.target)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open]);

  return (
    <div ref={rootRef} className="relative shrink-0">
      <button
        type="button"
        aria-label="外观与布局"
        aria-expanded={open}
        title="外观与布局 (Ctrl+Shift+L 切换深浅)"
        onClick={() => setOpen((v) => !v)}
        className={`ui-transition inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-2xs font-medium ${
          open
            ? "bg-[var(--bg-elevated)] text-[var(--text-primary)]"
            : "text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
        }`}
      >
        <ThemeModeGlyph mode={theme.themeMode} />
        <span className="hidden xl:inline">外观</span>
      </button>

      {open && (
        <div
          role="menu"
          data-appearance-menu="true"
          className="absolute right-0 top-full z-50 mt-1.5 w-64 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-2 shadow-2xl"
        >
          <div className="px-1.5 pb-1 text-2xs font-medium text-[var(--text-muted)]">主题外观</div>
          <div className="grid grid-cols-3 gap-1 rounded-lg bg-[var(--bg-canvas)]/80 p-1">
            {THEME_MODES.map((item) => {
              const active = theme.themeMode === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  aria-label={item.ariaLabel}
                  aria-pressed={active}
                  onClick={() => theme.setThemeMode(item.id)}
                  className={`ui-transition inline-flex items-center justify-center gap-1 rounded-md px-2 py-1 text-2xs font-medium whitespace-nowrap ${
                    active
                      ? "bg-[var(--bg-elevated)] text-[var(--text-primary)] shadow-sm"
                      : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  <ThemeModeGlyph mode={item.id} />
                  <span>{item.label}</span>
                </button>
              );
            })}
          </div>

          <button
            type="button"
            role="menuitemcheckbox"
            aria-checked={theme.terminalForceDark}
            onClick={() => theme.setTerminalForceDark(!theme.terminalForceDark)}
            className="ui-transition mt-1.5 flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-left text-2xs text-[var(--text-primary)] hover:bg-[var(--bg-card)]"
          >
            <span className="inline-flex items-center gap-1.5">
              <TerminalIcon className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
              终端强制暗底
            </span>
            <span
              className={`rounded px-1.5 py-0.5 text-2xs font-medium ${
                theme.terminalForceDark
                  ? "bg-sky-500/15 text-[var(--state-running)]"
                  : "text-[var(--text-muted)]"
              }`}
            >
              {theme.terminalForceDark ? "开" : "关"}
            </span>
          </button>

          {onResetLayout && (
            <div className="mt-1.5 border-t border-[var(--border-hairline)] pt-1.5">
              <button
                type="button"
                role="menuitem"
                data-testid="reset-layout-btn"
                onClick={() => {
                  setOpen(false);
                  onResetLayout();
                }}
                className="ui-transition flex w-full items-center gap-1.5 rounded-lg px-2 py-1.5 text-left text-2xs text-[var(--text-secondary)] hover:bg-[var(--bg-card)] hover:text-[var(--text-primary)]"
              >
                <RefreshIcon className="h-3.5 w-3.5" />
                <span>恢复默认布局</span>
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
