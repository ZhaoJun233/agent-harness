import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { consumeTerminalPrintables, createAnsiScanState } from "../src/hooks/terminalFit";
import { formatAgentWithId, resolveAgentDisplayName } from "../src/hooks/useAgentAliases";
import { clampNumber } from "../src/hooks/useLayoutPreferences";
import { createEventsSocket } from "../src/services/wsClient";
import { parseUnifiedDiff } from "../src/types/diff";
import { unquoteGitPath } from "../src/types/diffPath";
import { parseMarkdownBlocks } from "../src/types/markdownPreview";
import { formatSafeTerminalPathToken } from "../src/types/shellPath";

describe("Batch 1 & Batch 2 adversarial regressions", () => {
  it("escapes shell metacharacters and rejects control chars in terminal path insertion", () => {
    expect(formatSafeTerminalPathToken("src/app.ts")).toBe("src/app.ts ");
    expect(formatSafeTerminalPathToken("docs/my file.md")).toBe("'docs/my file.md' ");
    expect(formatSafeTerminalPathToken("evil/$(touch pwn).txt")).toBe("'evil/$(touch pwn).txt' ");
    expect(formatSafeTerminalPathToken("it's/file.txt")).toBe("'it'\\''s/file.txt' ");
    expect(formatSafeTerminalPathToken("bad\nrm -rf /")).toBeNull();
    expect(formatSafeTerminalPathToken("bad\rwhoami")).toBeNull();
    expect(formatSafeTerminalPathToken("bad\u0000path")).toBeNull();
  });

  it("keeps ApprovalModal and TaskFormModal scrollable with shrink-0 footer", () => {
    const approvalSrc = readFileSync(
      resolve(__dirname, "../src/components/ApprovalModal.tsx"),
      "utf-8",
    );
    const taskFormSrc = readFileSync(
      resolve(__dirname, "../src/components/TaskFormModal.tsx"),
      "utf-8",
    );
    expect(approvalSrc).toContain("max-h-[85vh]");
    expect(approvalSrc).toContain("overflow-y-auto");
    expect(approvalSrc).toContain("max-h-60");
    expect(taskFormSrc).toContain("max-h-[85vh]");
    expect(taskFormSrc).toContain("overflow-y-auto");
  });

  it("ignores split ANSI/OSC control frames in terminal output detection", () => {
    const state = createAnsiScanState();
    expect(consumeTerminalPrintables(state, "\u001b[32")).toBe(false);
    expect(consumeTerminalPrintables(state, "m\u001b]0;title")).toBe(false);
    expect(consumeTerminalPrintables(state, "\u0007")).toBe(false);
    expect(consumeTerminalPrintables(state, "hello")).toBe(true);
  });

  it("guards alias lookups against Object.prototype keys and malformed values", () => {
    const dirty = { "agent-1": "Coder", "bad-val": 123 } as unknown as Readonly<
      Record<string, string>
    >;
    expect(resolveAgentDisplayName("toString", dirty)).toBe("toString");
    expect(resolveAgentDisplayName("constructor", dirty)).toBe("constructor");
    expect(resolveAgentDisplayName("bad-val", dirty)).toBe("bad-val");
    expect(formatAgentWithId("agent-1", dirty)).toBe("Coder (agent-1)");
  });

  it("removes hardcoded dark classes from index.html and defines selection tokens", () => {
    const html = readFileSync(resolve(__dirname, "../index.html"), "utf-8");
    const css = readFileSync(resolve(__dirname, "../src/index.css"), "utf-8");
    expect(html).not.toContain("bg-slate-950");
    expect(html).not.toContain("selection:text-sky-100");
    expect(css).toContain("--selection-bg");
    expect(css).toContain("--selection-fg");
  });

  it("parses H4-H6 headings, indented fences, and 4-backtick nested fences", () => {
    const md = [
      "#### Level 4",
      "###### Level 6",
      "  ```ts",
      "  const x = 1;",
      "  ```",
      "````md",
      "```bash",
      "echo inside",
      "```",
      "````",
    ].join("\n");
    const blocks = parseMarkdownBlocks(md);
    expect(blocks).toEqual([
      { kind: "heading", level: 3, text: "Level 4" },
      { kind: "heading", level: 3, text: "Level 6" },
      { kind: "code", lang: "ts", content: "  const x = 1;" },
      { kind: "code", lang: "md", content: "```bash\necho inside\n```" },
    ]);
  });

  it("handles GIT binary patch, mixed header quoting, rename stats, and \\a/\\v escapes", () => {
    expect(unquoteGitPath('"\\a\\v"')).toBe("\u0007\u000b");
    const raw = [
      'diff --git a/old "b/new file.txt"',
      "GIT binary patch",
      "literal 0",
      "diff --git a/src/old/a.ts b/src/new/a.ts",
      "similarity index 100%",
      "rename from src/old/a.ts",
      "rename to src/new/a.ts",
      "diff --git a/x.ts b/y.ts",
      "rename from x.ts",
      "rename to y.ts",
    ].join("\n");
    const files = parseUnifiedDiff(raw, [
      { path: "new file.txt", additions: 0, deletions: 0, status: "modified" },
      { path: "src/{old => new}/a.ts", additions: 0, deletions: 0, status: "renamed" },
      { path: "x.ts => y.ts", additions: 0, deletions: 0, status: "renamed" },
    ]);
    expect(files).toHaveLength(3);
    expect(files[0]?.path).toBe("new file.txt");
    expect(files[0]?.isBinary).toBe(true);
    expect(files[1]?.path).toBe("src/new/a.ts");
    expect(files[2]?.path).toBe("y.ts");
  });

  it("falls back clampNumber to default on NaN and handles 1008 close without reason", async () => {
    expect(clampNumber(Number.NaN, 240, 420, 280)).toBe(280);
    expect(clampNumber(Number.POSITIVE_INFINITY, 320, 680, 440)).toBe(440);

    const origWs = globalThis.WebSocket;
    const statuses: string[] = [];
    class MinimalWs {
      onclose: ((ev: { code: number }) => void) | null = null;
      readyState = 0;
      close(): void {}
    }
    vi.stubGlobal("window", globalThis);
    globalThis.WebSocket = MinimalWs as unknown as typeof WebSocket;
    vi.stubGlobal("fetch", async () => Response.json({ ticket: "once", expires_in_secs: 30 }));
    let instance: MinimalWs | undefined;
    const OrigCtor = globalThis.WebSocket;
    globalThis.WebSocket = class extends (OrigCtor as unknown as typeof MinimalWs) {
      constructor() {
        super();
        instance = this;
      }
    } as unknown as typeof WebSocket;
    const handle = createEventsSocket({
      baseUrl: "http://127.0.0.1:18420",
      onEvent: () => {},
      onStatusChange: (s) => statuses.push(s),
    });
    await vi.waitFor(() => expect(instance).toBeDefined());
    expect(() => instance?.onclose?.({ code: 1008 })).not.toThrow();
    expect(statuses[statuses.length - 1]).toBe("closed");
    handle.dispose();
    globalThis.WebSocket = origWs;
    vi.unstubAllGlobals();
  });
});
