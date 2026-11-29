import { FitAddon } from "@xterm/addon-fit";
import { type ITheme, Terminal } from "@xterm/xterm";
import { useCallback, useEffect, useRef, useState } from "react";
import { createTerminalSocket, type TerminalSocketHandle } from "../services/wsClient";
import type { WsConnectionState } from "../types/protocol";
import { WARM_DARK_XTERM_THEME } from "../types/terminalThemes";
import {
  consumeTerminalPrintables,
  createAnsiScanState,
  createTerminalFitController,
} from "./terminalFit";

export interface UseAgentTerminalOptions {
  readonly agentId: string;
  readonly activePid: number | null;
  readonly xtermTheme?: ITheme;
  readonly fontSize?: number;
  readonly onRegisterWriter?: (agentId: string, writer: ((text: string) => void) | null) => void;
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
  const mod = event.ctrlKey || event.metaKey;
  if (!mod || event.altKey) return false;
  const key = event.key.toLowerCase();
  return (!event.shiftKey && (key === "b" || key === "j")) || (event.shiftKey && key === "l");
}

function attachSmartKeyHandler(term: Terminal, isAlive: () => boolean): void {
  term.attachCustomKeyEventHandler((event) => {
    if (event.type !== "keydown") return true;
    if (isWorkbenchGlobalChord(event)) return false;
    if (event.key.toLowerCase() === "c") return handleCopyKey(term, event, isAlive);
    if (isPasteChord(event)) {
      // 交由浏览器原生 paste 事件触发 xterm 括号粘贴，避免双重发送
      return false;
    }
    return true;
  });
}

export function useAgentTerminal(options: UseAgentTerminalOptions) {
  const {
    agentId,
    activePid,
    xtermTheme = WARM_DARK_XTERM_THEME,
    fontSize = 13,
    onRegisterWriter,
  } = options;
  const containerRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const socketRef = useRef<TerminalSocketHandle | null>(null);
  const fitAndSendRef = useRef<((forceSend: boolean) => void) | null>(null);
  const initialThemeRef = useRef<ITheme>(xtermTheme);
  const initialFontSizeRef = useRef<number>(fontSize);
  const hasOutputRef = useRef(false);
  const prevPidRef = useRef<number | null>(activePid);
  const [wsStatus, setWsStatus] = useState<WsConnectionState>("connecting");
  const [hasOutput, setHasOutput] = useState(false);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    hasOutputRef.current = false;
    setHasOutput(false);
    const ansiState = createAnsiScanState();
    const term = new Terminal({
      cursorBlink: true,
      fontSize: initialFontSizeRef.current,
      fontFamily: '"JetBrains Mono", "Cascadia Code", Consolas, monospace',
      scrollback: 5000,
      theme: initialThemeRef.current,
    });
    let disposed = false;
    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    attachSmartKeyHandler(term, () => !disposed);
    term.open(container);
    termRef.current = term;

    let rafId: number | null = null;
    const socket = createTerminalSocket({
      agentId,
      onData: (chunk) => {
        if (!hasOutputRef.current && consumeTerminalPrintables(ansiState, chunk)) {
          hasOutputRef.current = true;
          setHasOutput(true);
        }
        term.write(chunk);
      },
      onStatusChange: setWsStatus,
      onOpen: (isReconnect) => {
        if (isReconnect) {
          hasOutputRef.current = false;
          setHasOutput(false);
          term.reset();
        }
        fitAndSend(true);
      },
    });
    const fitAndSend = createTerminalFitController(container, term, fitAddon, (cols, rows) =>
      socket.sendResize(cols, rows),
    );
    fitAndSendRef.current = fitAndSend;
    socketRef.current = socket;

    const inputDisp = term.onData((data) => {
      socket.sendInput(data);
    });

    const scheduleFit = (): void => {
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        fitAndSend(false);
      });
    };

    scheduleFit();
    const observer = new ResizeObserver(scheduleFit);
    observer.observe(container);

    return () => {
      disposed = true;
      fitAndSendRef.current = null;
      socketRef.current = null;
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      observer.disconnect();
      inputDisp.dispose();
      socket.dispose();
      term.dispose();
      termRef.current = null;
    };
  }, [agentId]);

  useEffect(() => {
    initialThemeRef.current = xtermTheme;
    initialFontSizeRef.current = fontSize;
    const term = termRef.current;
    if (!term) return;
    term.options.theme = xtermTheme;
    term.options.fontSize = fontSize;
    fitAndSendRef.current?.(true);
  }, [fontSize, xtermTheme]);

  useEffect(() => {
    if (!onRegisterWriter) return;
    onRegisterWriter(agentId, (text: string) => {
      socketRef.current?.sendInput(text);
      termRef.current?.focus();
    });
    return () => onRegisterWriter(agentId, null);
  }, [agentId, onRegisterWriter]);

  useEffect(() => {
    if (activePid !== null && activePid !== prevPidRef.current) {
      hasOutputRef.current = false;
      setHasOutput(false);
    }
    prevPidRef.current = activePid;
    if (activePid !== null) {
      fitAndSendRef.current?.(true);
    }
  }, [activePid]);

  const clearTerminal = useCallback((): void => {
    hasOutputRef.current = false;
    setHasOutput(false);
    termRef.current?.clear();
  }, []);

  return { containerRef, wsStatus, hasOutput, clearTerminal };
}
