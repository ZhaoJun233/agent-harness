import { describe, expect, it } from "vitest";
import { parseUnifiedDiff } from "../src/types/diff";

describe("parseUnifiedDiff", () => {
  it("parses added, modified, renamed, and binary blocks with line numbers", () => {
    const raw = [
      "diff --git a/src/app.ts b/src/app.ts",
      "index 111..222 100644",
      "--- a/src/app.ts",
      "+++ b/src/app.ts",
      "@@ -10,3 +10,3 @@ export function run() {",
      " const a = 1;",
      "-const b = 2;",
      "+const b = 3;",
      " return a + b;",
      "diff --git a/old.txt b/new.txt",
      "similarity index 100%",
      "rename from old.txt",
      "rename to new.txt",
      "diff --git a/logo.png b/logo.png",
      "new file mode 100644",
      "Binary files /dev/null and b/logo.png differ",
    ].join("\n");

    const files = parseUnifiedDiff(raw, [
      { path: "src/app.ts", additions: 1, deletions: 1, status: "modified" },
      { path: "new.txt", additions: 0, deletions: 0, status: "renamed" },
      { path: "logo.png", additions: 0, deletions: 0, status: "added" },
    ]);

    expect(files).toHaveLength(3);
    expect(files[0]?.hunks[0]?.lines).toEqual([
      { kind: "context", oldLine: 10, newLine: 10, content: "const a = 1;" },
      { kind: "del", oldLine: 11, newLine: null, content: "const b = 2;" },
      { kind: "add", oldLine: null, newLine: 11, content: "const b = 3;" },
      { kind: "context", oldLine: 12, newLine: 12, content: "return a + b;" },
    ]);
    expect(files[1]?.status).toBe("renamed");
    expect(files[2]?.isBinary).toBe(true);
  });

  it("returns empty array for empty diff without stats", () => {
    expect(parseUnifiedDiff("", [])).toEqual([]);
  });
});
