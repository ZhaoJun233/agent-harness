import { useCallback, useEffect, useMemo, useState } from "react";
import { type ResolvedTheme, resolveXtermTheme, type ThemeMode } from "../types/terminalThemes";
import { readMigratedStorageItem } from "./storageMigration";

export const THEME_MODE_KEY = "lockbay.themeMode";
export const LEGACY_THEME_MODE_KEY = "ah.themeMode";
export const TERMINAL_FORCE_DARK_KEY = "lockbay.terminalForceDark";
export const LEGACY_TERMINAL_FORCE_DARK_KEY = "ah.terminalForceDark";
const MEDIA_DARK_QUERY = "(prefers-color-scheme: dark)";

function readStoredThemeMode(): ThemeMode {
  const storage = typeof window !== "undefined" ? window.localStorage : null;
  const raw = readMigratedStorageItem(storage, THEME_MODE_KEY, LEGACY_THEME_MODE_KEY);
  if (raw === "dark" || raw === "light" || raw === "system") return raw;
  return "dark";
}

function readStoredForceDark(): boolean {
  const storage = typeof window !== "undefined" ? window.localStorage : null;
  return (
    readMigratedStorageItem(storage, TERMINAL_FORCE_DARK_KEY, LEGACY_TERMINAL_FORCE_DARK_KEY) ===
    "true"
  );
}

function getSystemDarkMatch(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return true;
  }
  return window.matchMedia(MEDIA_DARK_QUERY).matches;
}

export function resolveThemeMode(mode: ThemeMode, systemPrefersDark: boolean): ResolvedTheme {
  if (mode === "system") return systemPrefersDark ? "dark" : "light";
  return mode;
}

export function applyDocumentTheme(resolved: ResolvedTheme): void {
  if (typeof document === "undefined") return;
  document.documentElement.dataset.theme = resolved;
  document.documentElement.classList.toggle("dark", resolved === "dark");
  document.documentElement.style.colorScheme = resolved;
}

export function initThemeBeforeMount(): ResolvedTheme {
  const mode = readStoredThemeMode();
  const resolved = resolveThemeMode(mode, getSystemDarkMatch());
  applyDocumentTheme(resolved);
  return resolved;
}

export function useThemePreference() {
  const [themeMode, setThemeModeState] = useState<ThemeMode>(readStoredThemeMode);
  const [terminalForceDark, setTerminalForceDarkState] = useState<boolean>(readStoredForceDark);
  const [systemPrefersDark, setSystemPrefersDark] = useState<boolean>(getSystemDarkMatch);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mql = window.matchMedia(MEDIA_DARK_QUERY);
    const onChange = (e: MediaQueryListEvent): void => setSystemPrefersDark(e.matches);
    setSystemPrefersDark(mql.matches);
    mql.addEventListener("change", onChange);
    return () => mql.removeEventListener("change", onChange);
  }, []);

  const resolvedTheme = resolveThemeMode(themeMode, systemPrefersDark);

  useEffect(() => {
    applyDocumentTheme(resolvedTheme);
  }, [resolvedTheme]);

  const setThemeMode = useCallback((next: ThemeMode): void => {
    setThemeModeState(next);
    try {
      window.localStorage.setItem(THEME_MODE_KEY, next);
    } catch {
      // 忽略存储写入异常
    }
  }, []);

  const setTerminalForceDark = useCallback((next: boolean): void => {
    setTerminalForceDarkState(next);
    try {
      window.localStorage.setItem(TERMINAL_FORCE_DARK_KEY, String(next));
    } catch {
      // 忽略存储写入异常
    }
  }, []);

  const cycleTheme = useCallback((): void => {
    setThemeMode(resolvedTheme === "dark" ? "light" : "dark");
  }, [resolvedTheme, setThemeMode]);

  const xtermTheme = useMemo(
    () => resolveXtermTheme(resolvedTheme, terminalForceDark),
    [resolvedTheme, terminalForceDark],
  );

  return {
    themeMode,
    setThemeMode,
    resolvedTheme,
    terminalForceDark,
    setTerminalForceDark,
    cycleTheme,
    xtermTheme,
  };
}

export type ThemePreferenceState = ReturnType<typeof useThemePreference>;
