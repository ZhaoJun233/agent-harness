import { describe, expect, it } from "vitest";
import { parseUnifiedDiff } from "../src/types/diff";
import { unquoteGitPath } from "../src/types/diffPath";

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
    expect(files[0]?.hunks[0]?.lines.map(({ id: _id, ...rest }) => rest)).toEqual([
      { kind: "context", oldLine: 10, newLine: 10, content: "const a = 1;" },
      { kind: "del", oldLine: 11, newLine: null, content: "const b = 2;" },
      { kind: "add", oldLine: null, newLine: 11, content: "const b = 3;" },
      { kind: "context", oldLine: 12, newLine: 12, content: "return a + b;" },
    ]);
    expect(files[1]?.status).toBe("renamed");
    expect(files[2]?.isBinary).toBe(true);
  });

  it("handles symmetric ' b/' paths, Git C-quoted UTF-8 paths, 8-line binary headers, and dual meta lines", () => {
    const raw = [
      "diff --git a/assets/a b/logo.png b/assets/a b/logo.png",
      "old mode 100644",
      "new mode 100755",
      "similarity index 90%",
      "rename from assets/a b/old.png",
      "rename to assets/a b/logo.png",
      "index 111..222",
      "Binary files a/assets/a b/old.png and b/assets/a b/logo.png differ",
      'diff --git "a/\\346\\226\\207\\346\\241\\243.md" "b/\\346\\226\\207\\346\\241\\243.md"',
      '--- "a/\\346\\226\\207\\346\\241\\243.md"',
      '+++ "b/\\346\\226\\207\\346\\241\\243.md"',
      "@@ -1,1 +1,1 @@",
      "-old",
      "\\ No newline at end of file",
      "+new",
      "\\ No newline at end of file",
    ].join("\n");

    const files = parseUnifiedDiff(raw, [
      { path: "assets/a b/logo.png", additions: 0, deletions: 0, status: "renamed" },
      { path: "文档.md", additions: 1, deletions: 1, status: "modified" },
    ]);

    expect(files).toHaveLength(2);
    expect(files[0]?.path).toBe("assets/a b/logo.png");
    expect(files[0]?.isBinary).toBe(true);
    expect(files[1]?.path).toBe("文档.md");
    const lineIds = files[1]?.hunks[0]?.lines.map((ln) => ln.id) ?? [];
    expect(new Set(lineIds).size).toBe(4);
  });

  it("deduplicates un-unquoted C-quoted stats against decoded diff blocks", () => {
    const raw = [
      'diff --git "a/\\346\\226\\207\\346\\241\\243.md" "b/\\346\\226\\207\\346\\241\\243.md"',
      '--- "a/\\346\\226\\207\\346\\241\\243.md"',
      '+++ "b/\\346\\226\\207\\346\\241\\243.md"',
      "@@ -1 +1 @@",
      "-a",
      "+b",
    ].join("\n");

    const files = parseUnifiedDiff(raw, [
      {
        path: '"\\346\\226\\207\\346\\241\\243.md"',
        additions: 1,
        deletions: 1,
        status: "modified",
      },
    ]);
    expect(files).toHaveLength(1);
    expect(files[0]?.path).toBe("文档.md");
  });

  it("returns empty array for empty diff without stats", () => {
    expect(parseUnifiedDiff("", [])).toEqual([]);
  });

  it("decodes astral-plane emoji inside C-quoted Git paths", () => {
    expect(unquoteGitPath('"a\\t🚀.txt"')).toBe("a\t🚀.txt");
  });
});
