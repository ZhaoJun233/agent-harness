import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import { useCallback, useEffect, useRef, useState } from "react";
import { createTerminalSocket } from "../services/wsClient";
import type { WsConnectionState } from "../types/protocol";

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

function attachSmartKeyHandler(term: Terminal, isAlive: () => boolean): void {
  term.attachCustomKeyEventHandler((event) => {
    if (event.type !== "keydown") return true;
    if (event.key.toLowerCase() === "c") return handleCopyKey(term, event, isAlive);
    if (isPasteChord(event)) {
      // 交由浏览器原生 paste 事件触发 xterm 括号粘贴，避免双重发送
      return false;
    }
    return true;
  });
}

export function useAgentTerminal(agentId: string, activePid: number | null) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitAndSendRef = useRef<((forceSend: boolean) => void) | null>(null);
  const [wsStatus, setWsStatus] = useState<WsConnectionState>("connecting");

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const term = new Terminal({
      cursorBlink: true,
      fontSize: 13,
      fontFamily: '"JetBrains Mono", "Cascadia Code", Consolas, monospace',
      scrollback: 5000,
      theme: {
        background: "#020617",
        foreground: "#e2e8f0",
        cursor: "#38bdf8",
        selectionBackground: "#1e3a5f",
      },
    });
    let disposed = false;
    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    attachSmartKeyHandler(term, () => !disposed);
    term.open(container);
    termRef.current = term;

    let rafId: number | null = null;
    let lastCols = 0;
    let lastRows = 0;

    const fitAndSend = (forceSend: boolean): void => {
      if (container.clientWidth === 0 || container.clientHeight === 0) return;
      try {
        fitAddon.fit();
      } catch {
        return;
      }
      if (forceSend || term.cols !== lastCols || term.rows !== lastRows) {
        lastCols = term.cols;
        lastRows = term.rows;
        socket.sendResize(term.cols, term.rows);
      }
    };
    fitAndSendRef.current = fitAndSend;

    const socket = createTerminalSocket({
      agentId,
      onData: (chunk) => {
        term.write(chunk);
      },
      onStatusChange: setWsStatus,
      onOpen: (isReconnect) => {
        if (isReconnect) {
          term.reset();
        }
        fitAndSend(true);
      },
    });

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
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      observer.disconnect();
      inputDisp.dispose();
      socket.dispose();
      term.dispose();
      termRef.current = null;
    };
  }, [agentId]);

  useEffect(() => {
    if (activePid !== null) {
      fitAndSendRef.current?.(true);
    }
  }, [activePid]);

  const clearTerminal = useCallback((): void => {
    termRef.current?.clear();
  }, []);

  return { containerRef, wsStatus, clearTerminal };
}
