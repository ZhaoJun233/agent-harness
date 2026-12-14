import { Terminal } from "@xterm/xterm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createTerminalOutput } from "../src/hooks/terminalOutput";

describe("guarded Shell DECSET", () => {
  let term: Terminal;
  const flush = () => new Promise<void>((resolve) => term.write("", resolve));

  beforeEach(() => {
    term = new Terminal();
  });
  afterEach(() => term.dispose());

  it.each(["1004;2004", "2004;1004", "1;1004;2004;1004"])(
    "keeps other modes in %s",
    async (params) => {
      const output = createTerminalOutput(term, true);
      for (const char of `\x1b[?${params}h`) output.write(char);
      await flush();
      expect(term.modes.sendFocusMode).toBe(false);
      expect(term.modes.bracketedPasteMode).toBe(true);
      expect(term.modes.applicationCursorKeysMode).toBe(params.startsWith("1;"));
      output.write("\x1b[?2004;1004l");
      await flush();
      expect(term.modes.bracketedPasteMode).toBe(false);
      expect(term.modes.sendFocusMode).toBe(false);
    },
  );

  it("discards an unfinished mode request on reconnect", async () => {
    const output = createTerminalOutput(term, true);
    output.write("\x1b[?1004;20");
    output.reset();
    output.write("04h");
    await flush();
    expect(term.modes.bracketedPasteMode).toBe(false);
    expect(term.buffer.active.getLine(0)?.translateToString(true)).toBe("04h");
  });

  it("preserves same-frame reset ordering and user input", async () => {
    const output = createTerminalOutput(term, true);
    const input: string[] = [];
    term.onData((data) => input.push(data));
    output.write("\x1b[?1004h\x1b[?1004;2004h\x1b[?2004l");
    await flush();
    expect(term.modes.sendFocusMode).toBe(false);
    expect(term.modes.bracketedPasteMode).toBe(false);
    term.input("\x1b[I");
    expect(input).toEqual(["\x1b[I"]);
  });

  it("resets inherited focus and leaves non-Shell DECSET intact", async () => {
    const output = createTerminalOutput(term, false);
    output.write("\x1b[?2004;1004h");
    await flush();
    expect(term.modes.sendFocusMode).toBe(true);
    output.setShell(true);
    await flush();
    expect(term.modes.sendFocusMode).toBe(false);
    expect(term.modes.bracketedPasteMode).toBe(true);
    output.setShell(false);
    output.write("\x1b[?1004h");
    await flush();
    expect(term.modes.sendFocusMode).toBe(true);
  });
});
