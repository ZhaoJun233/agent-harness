import type { ITheme } from "@xterm/xterm";

export type ThemeMode = "dark" | "light" | "system";
export type ResolvedTheme = "dark" | "light";

export const WARM_DARK_XTERM_THEME: ITheme = {
  background: "#090807",
  foreground: "#FAFAF9",
  cursor: "#38BDF8",
  cursorAccent: "#090807",
  selectionBackground: "rgba(56, 189, 248, 0.25)",
  black: "#1C1917",
  red: "#F87171",
  green: "#34D399",
  yellow: "#FBBF24",
  blue: "#38BDF8",
  magenta: "#C084FC",
  cyan: "#22D3EE",
  white: "#E7E5E4",
  brightBlack: "#78716C",
  brightRed: "#FCA5A5",
  brightGreen: "#6EE7B7",
  brightYellow: "#FDE68A",
  brightBlue: "#7DD3FC",
  brightMagenta: "#D8B4FE",
  brightCyan: "#67E8F9",
  brightWhite: "#FAFAF9",
};

export const WARM_LIGHT_XTERM_THEME: ITheme = {
  background: "#FCFBF9",
  foreground: "#1C1917",
  cursor: "#1C1917",
  cursorAccent: "#FCFBF9",
  selectionBackground: "rgba(2, 132, 199, 0.18)",
  black: "#1C1917",
  red: "#DC2626",
  green: "#059669",
  yellow: "#D97706",
  blue: "#0284C7",
  magenta: "#9333EA",
  cyan: "#0891B2",
  white: "#E7E5E4",
  brightBlack: "#78716C",
  brightRed: "#EF4444",
  brightGreen: "#10B981",
  brightYellow: "#F59E0B",
  brightBlue: "#0EA5E9",
  brightMagenta: "#A855F7",
  brightCyan: "#06B6D4",
  brightWhite: "#FAFAF9",
};

export function resolveXtermTheme(
  resolvedTheme: ResolvedTheme,
  terminalForceDark: boolean,
): ITheme {
  if (terminalForceDark || resolvedTheme === "dark") {
    return WARM_DARK_XTERM_THEME;
  }
  return WARM_LIGHT_XTERM_THEME;
}

function skipOscSequence(text: string, start: number): number {
  let i = start;
  while (i < text.length) {
    const code = text.charCodeAt(i);
    if (code === 0x07) return i + 1;
    if (code === 0x1b && text.charCodeAt(i + 1) === 0x5c) return i + 2;
    i += 1;
  }
  return i;
}

function skipCsiSequence(text: string, start: number): number {
  let i = start;
  while (i < text.length) {
    const code = text.charCodeAt(i);
    i += 1;
    if (code >= 0x40 && code <= 0x7e) return i;
  }
  return i;
}

function consumeEscAt(chunk: string, i: number): number | null {
  const code = chunk.charCodeAt(i);
  if (code === 0x9b) return skipCsiSequence(chunk, i + 1);
  if (code !== 0x1b) return null;
  const next = chunk.charCodeAt(i + 1);
  if (next === 0x5b) return skipCsiSequence(chunk, i + 2);
  if (next === 0x5d) return skipOscSequence(chunk, i + 2);
  return i + (next ? 2 : 1);
}

export function stripTerminalControlSequences(chunk: string): string {
  let out = "";
  let i = 0;
  while (i < chunk.length) {
    const skipped = consumeEscAt(chunk, i);
    if (skipped !== null) {
      i = skipped;
      continue;
    }
    const code = chunk.charCodeAt(i);
    if (code >= 0x20 || code === 0x09) out += chunk[i];
    i += 1;
  }
  return out;
}

export function hasPrintableTerminalOutput(chunk: string): boolean {
  return stripTerminalControlSequences(chunk).trim().length > 0;
}
