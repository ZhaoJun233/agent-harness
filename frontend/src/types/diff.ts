import type { DiffFileStat } from "./protocol";

export type DiffLineKind = "context" | "add" | "del" | "meta";

export interface DiffLine {
  readonly kind: DiffLineKind;
  readonly oldLine: number | null;
  readonly newLine: number | null;
  readonly content: string;
}

export interface DiffHunk {
  readonly header: string;
  readonly lines: readonly DiffLine[];
}

export interface ParsedDiffFile {
  readonly path: string;
  readonly status: DiffFileStat["status"];
  readonly additions: number;
  readonly deletions: number;
  readonly isBinary: boolean;
  readonly hunks: readonly DiffHunk[];
}

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;
const DIFF_SPLIT_RE = /^diff --git /m;
const HEADER_SCAN_LIMIT = 6;

function extractBlockPath(header: string, headLines: readonly string[]): string {
  for (const line of headLines) {
    if (line.startsWith("rename to ")) return line.slice(10);
  }
  for (const line of headLines) {
    if (line.startsWith("+++ b/")) return line.slice(6).replace(/\t+$/, "");
  }
  for (const line of headLines) {
    if (line.startsWith("--- a/")) return line.slice(6).replace(/\t+$/, "");
  }
  const bIdx = header.lastIndexOf(" b/");
  return bIdx !== -1 ? header.slice(bIdx + 3) : header;
}

function extractBlockStatus(headLines: readonly string[]): DiffFileStat["status"] {
  if (headLines.some((ln) => ln.startsWith("new file mode"))) return "added";
  if (headLines.some((ln) => ln.startsWith("deleted file mode"))) return "deleted";
  if (headLines.some((ln) => ln.startsWith("rename from "))) return "renamed";
  return "modified";
}

function classifyHunkLine(
  line: string,
  oldNum: number,
  newNum: number,
): {
  readonly parsed: DiffLine;
  readonly nextOld: number;
  readonly nextNew: number;
  readonly addDelta: number;
  readonly delDelta: number;
} {
  if (line.startsWith("+")) {
    return {
      parsed: { kind: "add", oldLine: null, newLine: newNum, content: line.slice(1) },
      nextOld: oldNum,
      nextNew: newNum + 1,
      addDelta: 1,
      delDelta: 0,
    };
  }
  if (line.startsWith("-")) {
    return {
      parsed: { kind: "del", oldLine: oldNum, newLine: null, content: line.slice(1) },
      nextOld: oldNum + 1,
      nextNew: newNum,
      addDelta: 0,
      delDelta: 1,
    };
  }
  if (line.startsWith("\\")) {
    return {
      parsed: { kind: "meta", oldLine: null, newLine: null, content: line },
      nextOld: oldNum,
      nextNew: newNum,
      addDelta: 0,
      delDelta: 0,
    };
  }
  const content = line.startsWith(" ") ? line.slice(1) : line;
  return {
    parsed: { kind: "context", oldLine: oldNum, newLine: newNum, content },
    nextOld: oldNum + 1,
    nextNew: newNum + 1,
    addDelta: 0,
    delDelta: 0,
  };
}

function parseBlockHunks(lines: readonly string[]): {
  readonly hunks: readonly DiffHunk[];
  readonly additions: number;
  readonly deletions: number;
} {
  const hunks: DiffHunk[] = [];
  let currentHeader: string | null = null;
  let currentLines: DiffLine[] = [];
  let oldNum = 0;
  let newNum = 0;
  let additions = 0;
  let deletions = 0;

  const flush = (): void => {
    if (currentHeader !== null) {
      hunks.push({ header: currentHeader, lines: currentLines });
    }
  };

  const bodyLines = lines.slice(1);
  if (bodyLines.at(-1) === "") {
    bodyLines.pop();
  }
  for (const line of bodyLines) {
    const match = HUNK_HEADER_RE.exec(line);
    if (match) {
      flush();
      currentHeader = line;
      currentLines = [];
      oldNum = Number(match[1] ?? "0");
      newNum = Number(match[2] ?? "0");
      continue;
    }
    if (currentHeader === null) continue;
    const step = classifyHunkLine(line, oldNum, newNum);
    currentLines.push(step.parsed);
    oldNum = step.nextOld;
    newNum = step.nextNew;
    additions += step.addDelta;
    deletions += step.delDelta;
  }
  flush();
  return { hunks, additions, deletions };
}

export function parseUnifiedDiff(
  rawDiff: string,
  stats: readonly DiffFileStat[],
): readonly ParsedDiffFile[] {
  const statMap = new Map<string, DiffFileStat>(stats.map((item) => [item.path, item]));
  const seen = new Set<string>();
  const parsed: ParsedDiffFile[] = [];

  for (const block of rawDiff.split(DIFF_SPLIT_RE).slice(1)) {
    const lines = block.split(/\r?\n/);
    const header = lines[0];
    if (header === undefined) continue;
    const headLines = lines.slice(0, HEADER_SCAN_LIMIT);
    const path = extractBlockPath(header, headLines);
    const stat = statMap.get(path);
    const isBinary = headLines.some((ln) => ln.startsWith("Binary files "));
    const { hunks, additions, deletions } = parseBlockHunks(lines);
    seen.add(path);
    parsed.push({
      path,
      status: stat?.status ?? extractBlockStatus(headLines),
      additions: stat?.additions ?? additions,
      deletions: stat?.deletions ?? deletions,
      isBinary,
      hunks,
    });
  }

  for (const stat of stats) {
    if (!seen.has(stat.path)) {
      parsed.push({
        path: stat.path,
        status: stat.status,
        additions: stat.additions,
        deletions: stat.deletions,
        isBinary: false,
        hunks: [],
      });
    }
  }
  return parsed;
}
