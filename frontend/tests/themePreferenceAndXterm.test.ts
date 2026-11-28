// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  initThemeBeforeMount,
  resolveThemeMode,
  type ThemePreferenceState,
  useThemePreference,
} from "../src/hooks/useThemePreference";
import {
  resolveXtermTheme,
  WARM_DARK_XTERM_THEME,
  WARM_LIGHT_XTERM_THEME,
} from "../src/types/terminalThemes";

let latestTheme: ThemePreferenceState;
function ThemeProbe() {
  latestTheme = useThemePreference();
  return null;
}

describe("themePreferenceAndXterm", () => {
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    window.localStorage.clear();
    delete document.documentElement.dataset.theme;
  });

  afterEach(async () => {
    if (root) {
      await act(async () => root.unmount());
    }
    vi.unstubAllGlobals();
  });

  it("resolves dark, light, system modes and terminalForceDark xterm palette", () => {
    expect(resolveThemeMode("dark", false)).toBe("dark");
    expect(resolveThemeMode("light", true)).toBe("light");
    expect(resolveThemeMode("system", true)).toBe("dark");
    expect(resolveThemeMode("system", false)).toBe("light");

    expect(resolveXtermTheme("light", false)).toEqual(WARM_LIGHT_XTERM_THEME);
    expect(resolveXtermTheme("light", true)).toEqual(WARM_DARK_XTERM_THEME);
    expect(resolveXtermTheme("dark", false)).toEqual(WARM_DARK_XTERM_THEME);
  });

  it("cycles dark <-> light cleanly when triggered by user or shortcut", async () => {
    root = createRoot(document.createElement("div"));
    await act(async () => root.render(createElement(ThemeProbe)));
    expect(latestTheme.resolvedTheme).toBe("dark");
    await act(async () => {
      latestTheme.cycleTheme();
    });
    expect(latestTheme.resolvedTheme).toBe("light");
    expect(latestTheme.xtermTheme).toEqual(WARM_LIGHT_XTERM_THEME);
  });

  it("initializes before mount without FOUC and reacts to system media changes", async () => {
    let mediaListener: ((e: MediaQueryListEvent) => void) | null = null;
    vi.stubGlobal(
      "matchMedia",
      vi.fn().mockImplementation(() => ({
        matches: false,
        media: "(prefers-color-scheme: dark)",
        addEventListener: (_type: string, cb: (e: MediaQueryListEvent) => void) => {
          mediaListener = cb;
        },
        removeEventListener: vi.fn(),
      })),
    );

    window.localStorage.setItem("ah.themeMode", "system");
    expect(initThemeBeforeMount()).toBe("light");
    expect(document.documentElement.dataset.theme).toBe("light");

    root = createRoot(document.createElement("div"));
    await act(async () => root.render(createElement(ThemeProbe)));

    expect(latestTheme.resolvedTheme).toBe("light");
    expect(latestTheme.xtermTheme.background).toBe("#FCFBF9");

    await act(async () => {
      latestTheme.setTerminalForceDark(true);
    });
    expect(latestTheme.xtermTheme.background).toBe("#090807");

    await act(async () => {
      mediaListener?.({ matches: true } as MediaQueryListEvent);
    });
    expect(latestTheme.resolvedTheme).toBe("dark");
    expect(document.documentElement.dataset.theme).toBe("dark");
  });
});
