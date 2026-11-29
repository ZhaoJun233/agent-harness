import type { FitAddon } from "@xterm/addon-fit";
import type { Terminal } from "@xterm/xterm";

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
