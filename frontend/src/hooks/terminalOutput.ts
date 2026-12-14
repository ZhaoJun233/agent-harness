import type { Terminal } from "@xterm/xterm";

const escChar = "\x1b";
const csi = `(?:${escChar}\\[|\x9b)`;
const incomplete = new RegExp(`(?:${escChar}|${csi}(?:\\?[0-9;:]*)?)$`);
const decset = new RegExp(`(${csi})\\?([0-9;:]+)h`, "g");
const maxPending = 4096;

export function createTerminalOutput(term: Pick<Terminal, "write" | "reset">, shell: boolean) {
  let pending = "";

  function write(chunk: string) {
    if (!shell) return term.write(chunk);
    const data = pending + chunk;
    pending = incomplete.exec(data.slice(-maxPending))?.[0] ?? "";
    const complete = data.slice(0, data.length - pending.length);
    if (!complete) return;
    const output = complete.replace(decset, (sequence, prefix: string, modes: string) => {
      const params = modes.split(";");
      const rest = params.filter((param) => !/^0*1004(?::|$)/.test(param));
      if (rest.length === params.length) return sequence;
      return rest.length ? `${prefix}?${rest.join(";")}h` : "";
    });
    if (output) term.write(output);
  }

  return {
    write,
    setShell(enabled: boolean) {
      if (shell === enabled) return;
      shell = enabled;
      pending = "";
      if (enabled) term.write("\x1b[?1004l");
    },
    reset() {
      pending = "";
      term.reset();
    },
  };
}
