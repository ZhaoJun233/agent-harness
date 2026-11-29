import { useCallback, useEffect, useMemo, useState } from "react";
import { type ResolvedTheme, resolveXtermTheme, type ThemeMode } from "../types/terminalThemes";

const THEME_MODE_KEY = "ah.themeMode";
const TERMINAL_FORCE_DARK_KEY = "ah.terminalForceDark";
const MEDIA_DARK_QUERY = "(prefers-color-scheme: dark)";

function readStoredThemeMode(): ThemeMode {
  try {
    const raw = window.localStorage.getItem(THEME_MODE_KEY);
    if (raw === "dark" || raw === "light" || raw === "system") return raw;
  } catch {
    // 忽略受限环境下的存储读取异常
  }
  return "dark";
}

function readStoredForceDark(): boolean {
  try {
    return window.localStorage.getItem(TERMINAL_FORCE_DARK_KEY) === "true";
  } catch {
    return false;
  }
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
