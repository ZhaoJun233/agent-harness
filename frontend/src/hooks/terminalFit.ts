import type { FitAddon } from "@xterm/addon-fit";
import type { Terminal } from "@xterm/xterm";
import { isGlobalAgentOsChord } from "./useGlobalShortcuts";

export interface AnsiScanState {
  mode: "none" | "start" | "csi" | "osc";
  oscEsc: boolean;
}

export function createAnsiScanState(): AnsiScanState {
  return { mode: "none", oscEsc: false };
}

function stepOscChar(state: AnsiScanState, code: number): void {
  if (code === 0x07) {
    state.mode = "none";
    state.oscEsc = false;
  } else if (state.oscEsc && code === 0x5c) {
    state.mode = "none";
    state.oscEsc = false;
  } else {
    state.oscEsc = code === 0x1b;
  }
}

function stepPlainChar(state: AnsiScanState, ch: string, code: number): boolean {
  if (code === 0x1b) {
    state.mode = "start";
    return false;
  }
  if (code === 0x9b) {
    state.mode = "csi";
    return false;
  }
  return (code >= 0x20 || code === 0x09) && ch.trim().length > 0;
}

function stepAnsiChar(state: AnsiScanState, ch: string, code: number): boolean {
  if (state.mode === "osc") {
    stepOscChar(state, code);
    return false;
  }
  if (state.mode === "csi") {
    if (code >= 0x40 && code <= 0x7e) state.mode = "none";
    return false;
  }
  if (state.mode === "start") {
    state.mode = code === 0x5b ? "csi" : code === 0x5d ? "osc" : "none";
    return false;
  }
  return stepPlainChar(state, ch, code);
}

export function consumeTerminalPrintables(state: AnsiScanState, chunk: string): boolean {
  for (let i = 0; i < chunk.length; i += 1) {
    const ch = chunk[i] ?? "";
    if (stepAnsiChar(state, ch, ch.charCodeAt(0))) {
      return true;
    }
  }
  return false;
}

export function createTerminalFitController(
  container: HTMLDivElement,
  term: Terminal,
  fitAddon: FitAddon,
  sendResize: (cols: number, rows: number) => void,
): (forceSend: boolean) => void {
  let lastCols = 0;
  let lastRows = 0;
  let pendingForceResize = false;

  return (forceSend: boolean): void => {
    if (container.clientWidth === 0 || container.clientHeight === 0) {
      if (forceSend) pendingForceResize = true;
      return;
    }
    try {
      fitAddon.fit();
    } catch {
      return;
    }
    if (forceSend || pendingForceResize || term.cols !== lastCols || term.rows !== lastRows) {
      pendingForceResize = false;
      lastCols = term.cols;
      lastRows = term.rows;
      sendResize(term.cols, term.rows);
    }
  };
}

function fallbackExecCopy(text: string): boolean {
  const area = document.createElement("textarea");
  area.value = text;
  area.style.position = "fixed";
  area.style.opacity = "0";
  document.body.appendChild(area);
  area.select();
  let ok = false;
  try {
    ok = document.execCommand("copy");
  } catch {
    ok = false;
  }
  document.body.removeChild(area);
  return ok;
}

function copyTextWithFallback(text: string, onDone: () => void, onFallbackFocus: () => void): void {
  if (navigator.clipboard?.writeText) {
    void navigator.clipboard
      .writeText(text)
      .then(onDone)
      .catch(() => {
        const copied = fallbackExecCopy(text);
        onFallbackFocus();
        if (copied) onDone();
      });
    return;
  }
  const copied = fallbackExecCopy(text);
  onFallbackFocus();
  if (copied) onDone();
}

function isPlainCtrlC(event: KeyboardEvent): boolean {
  return event.ctrlKey && !event.shiftKey && !event.metaKey && !event.altKey;
}

function isDedicatedCopyChord(event: KeyboardEvent): boolean {
  return ((event.ctrlKey && event.shiftKey) || event.metaKey) && !event.altKey;
}

function isPasteChord(event: KeyboardEvent): boolean {
  return (event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === "v";
}

function copySelection(term: Terminal, isAlive: () => boolean): void {
  if (!term.hasSelection()) return;
  copyTextWithFallback(
    term.getSelection(),
    () => {
      if (isAlive()) term.clearSelection();
    },
    () => {
      if (isAlive()) term.focus();
    },
  );
}

function handleCopyKey(term: Terminal, event: KeyboardEvent, isAlive: () => boolean): boolean {
  if (isDedicatedCopyChord(event)) {
    event.preventDefault();
    copySelection(term, isAlive);
    return false;
  }
  if (isPlainCtrlC(event) && term.hasSelection()) {
    event.preventDefault();
    copySelection(term, isAlive);
    return false;
  }
  return true;
}

function isWorkbenchGlobalChord(event: KeyboardEvent): boolean {
  if (isGlobalAgentOsChord(event)) return true;
  const mod = event.ctrlKey || event.metaKey;
  if (!mod || event.altKey) return false;
  const key = event.key.toLowerCase();
  return (
    (!event.shiftKey &&
      (key === "b" || key === "j" || key === "`" || event.code === "Backquote")) ||
    (event.shiftKey && (key === "l" || key === "f" || key === "w"))
  );
}

function handleSmartKeyDown(
  term: Terminal,
  event: KeyboardEvent,
  isAlive: () => boolean,
  readOnly: boolean,
): boolean {
  if (event.defaultPrevented || isWorkbenchGlobalChord(event)) return false;
  if (event.key.toLowerCase() === "c") {
    const res = handleCopyKey(term, event, isAlive);
    return !readOnly && res;
  }
  if (isPasteChord(event)) {
    if (readOnly) event.preventDefault();
    // 交由浏览器原生 paste 事件触发 xterm 括号粘贴，避免双重发送
    return false;
  }
  return !readOnly;
}

export function attachSmartKeyHandler(
  term: Terminal,
  isAlive: () => boolean,
  readOnly = false,
): void {
  term.attachCustomKeyEventHandler((event) => {
    if (event.type !== "keydown" || event.isComposing || event.keyCode === 229) return !readOnly;
    return handleSmartKeyDown(term, event, isAlive, readOnly);
  });
}
