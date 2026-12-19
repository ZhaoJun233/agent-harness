import { FitAddon } from "@xterm/addon-fit";
import { type ITheme, Terminal } from "@xterm/xterm";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createTerminalSocket, type TerminalSocketHandle } from "../services/wsClient";
import type { WsConnectionState } from "../types/protocol";
import { WARM_DARK_XTERM_THEME, WARM_LIGHT_XTERM_THEME } from "../types/terminalThemes";
import { makeTerminalKey } from "../types/workspaces";
import { isAgentOsProcessId } from "./agentOsTerminalSlot";
import {
  attachSmartKeyHandler,
  consumeTerminalPrintables,
  createAnsiScanState,
  createTerminalFitController,
} from "./terminalFit";
import { createTerminalOutput } from "./terminalOutput";

export interface UseAgentTerminalOptions {
  readonly closing?: boolean;
  readonly workspaceId: string;
  readonly agentId: string;
  readonly guardedShell: boolean;
  readonly activePid: number | null;
  readonly xtermTheme?: ITheme;
  readonly fontSize?: number;
  readonly onRegisterWriter?: (
    terminalKey: string,
    writer: ((text: string) => void) | null,
  ) => void;
}

function minimumContrast(theme: ITheme): number {
  return theme.background === WARM_LIGHT_XTERM_THEME.background ? 4.5 : 1;
}

export function useAgentTerminal(options: UseAgentTerminalOptions) {
  const {
    workspaceId,
    closing = false,
    agentId,
    guardedShell,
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
  const outputRef = useRef<ReturnType<typeof createTerminalOutput> | null>(null);
  const shellRef = useRef(guardedShell);
  const readOnly = isAgentOsProcessId(agentId);

  useLayoutEffect(() => {
    shellRef.current = guardedShell;
    outputRef.current?.setShell(guardedShell);
  }, [guardedShell]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container || closing) return;

    hasOutputRef.current = false;
    setHasOutput(false);
    const ansiState = createAnsiScanState();
    const term = new Terminal({
      cursorBlink: !readOnly,
      disableStdin: readOnly,
      fontSize: initialFontSizeRef.current,
      fontFamily: '"JetBrains Mono", "Cascadia Code", Consolas, monospace',
      scrollback: 5000,
      theme: initialThemeRef.current,
      minimumContrastRatio: minimumContrast(initialThemeRef.current),
    });
    let disposed = false;
    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    const output = createTerminalOutput(term, shellRef.current);
    outputRef.current = output;
    attachSmartKeyHandler(term, () => !disposed, readOnly);
    term.open(container);
    termRef.current = term;

    let rafId: number | null = null;
    const socket = createTerminalSocket({
      workspaceId,
      agentId,
      onData: (chunk) => {
        if (!hasOutputRef.current && consumeTerminalPrintables(ansiState, chunk)) {
          hasOutputRef.current = true;
          setHasOutput(true);
        }
        output.write(chunk);
      },
      onStatusChange: setWsStatus,
      onOpen: (isReconnect) => {
        if (isReconnect) {
          hasOutputRef.current = false;
          setHasOutput(false);
          output.reset();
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
      if (!readOnly) socket.sendInput(data);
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
      outputRef.current = null;
      socket.dispose();
      term.dispose();
      termRef.current = null;
    };
  }, [workspaceId, agentId, closing, readOnly]);

  useEffect(() => {
    initialThemeRef.current = xtermTheme;
    initialFontSizeRef.current = fontSize;
    const term = termRef.current;
    if (!term) return;
    term.options.theme = xtermTheme;
    term.options.minimumContrastRatio = minimumContrast(xtermTheme);
    term.options.fontSize = fontSize;
    fitAndSendRef.current?.(true);
  }, [fontSize, xtermTheme]);

  useEffect(() => {
    if (!onRegisterWriter) return;
    const terminalKey = makeTerminalKey(workspaceId, agentId);
    if (readOnly) {
      onRegisterWriter(terminalKey, null);
      return;
    }
    onRegisterWriter(terminalKey, (text: string) => {
      socketRef.current?.sendInput(text);
      termRef.current?.focus();
    });
    return () => onRegisterWriter(terminalKey, null);
  }, [workspaceId, agentId, onRegisterWriter, readOnly]);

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
