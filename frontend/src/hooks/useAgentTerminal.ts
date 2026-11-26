import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import { useCallback, useEffect, useRef, useState } from "react";
import { createTerminalSocket, type WsConnectionState } from "../services/wsClient";

function isCopyShortcut(event: KeyboardEvent): boolean {
  return (event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === "c";
}

function isPasteShortcut(event: KeyboardEvent): boolean {
  return (event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === "v";
}

function handleCopyShortcut(term: Terminal, event: KeyboardEvent): boolean {
  if (!term.hasSelection()) return true;
  const selected = term.getSelection();
  term.clearSelection();
  event.preventDefault();
  if (selected && navigator.clipboard) {
    void navigator.clipboard.writeText(selected).catch(() => {});
  }
  return false;
}

function attachSmartKeyHandler(term: Terminal): void {
  term.attachCustomKeyEventHandler((event) => {
    if (event.type !== "keydown") return true;
    if (isCopyShortcut(event)) return handleCopyShortcut(term, event);
    if (isPasteShortcut(event)) {
      // 交由浏览器原生 paste 事件触发 xterm 括号粘贴，避免双重发送
      return false;
    }
    return true;
  });
}

export function useAgentTerminal(agentId: string) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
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
    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    attachSmartKeyHandler(term);
    term.open(container);
    termRef.current = term;

    const socket = createTerminalSocket({
      agentId,
      onData: (chunk) => {
        term.write(chunk);
      },
      onStatusChange: setWsStatus,
      onOpen: () => {
        fitAddon.fit();
        socket.sendResize(term.cols, term.rows);
      },
    });

    const inputDisp = term.onData((data) => {
      socket.sendInput(data);
    });

    const syncFit = (): void => {
      if (container.clientWidth === 0 || container.clientHeight === 0) return;
      fitAddon.fit();
      socket.sendResize(term.cols, term.rows);
    };

    syncFit();
    const observer = new ResizeObserver(syncFit);
    observer.observe(container);

    return () => {
      observer.disconnect();
      inputDisp.dispose();
      socket.dispose();
      term.dispose();
      termRef.current = null;
    };
  }, [agentId]);

  const clearTerminal = useCallback((): void => {
    termRef.current?.clear();
  }, []);

  return { containerRef, wsStatus, clearTerminal };
}
