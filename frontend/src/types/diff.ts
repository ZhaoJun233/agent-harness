import { extractBlockPath, extractBlockStatus, unquoteGitPath } from "./diffPath";
import type { DiffFileStat } from "./protocol";

export type DiffLineKind = "context" | "add" | "del" | "meta";

export interface DiffLine {
  readonly id: string;
  readonly kind: DiffLineKind;
  readonly oldLine: number | null;
  readonly newLine: number | null;
  readonly content: string;
}

export interface DiffHunk {
  readonly id: string;
  readonly header: string;
  readonly lines: readonly DiffLine[];
}

export interface ParsedDiffFile {
  readonly id: string;
  readonly path: string;
  readonly status: DiffFileStat["status"];
  readonly additions: number;
  readonly deletions: number;
  readonly isBinary: boolean;
  readonly hunks: readonly DiffHunk[];
}

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;
const DIFF_SPLIT_RE = /^diff --git /m;

function classifyHunkLine(
  id: string,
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
      parsed: { id, kind: "add", oldLine: null, newLine: newNum, content: line.slice(1) },
      nextOld: oldNum,
      nextNew: newNum + 1,
      addDelta: 1,
      delDelta: 0,
    };
  }
  if (line.startsWith("-")) {
    return {
      parsed: { id, kind: "del", oldLine: oldNum, newLine: null, content: line.slice(1) },
      nextOld: oldNum + 1,
      nextNew: newNum,
      addDelta: 0,
      delDelta: 1,
    };
  }
  if (line.startsWith("\\")) {
    return {
      parsed: { id, kind: "meta", oldLine: null, newLine: null, content: line },
      nextOld: oldNum,
      nextNew: newNum,
      addDelta: 0,
      delDelta: 0,
    };
  }
  const content = line.startsWith(" ") ? line.slice(1) : line;
  return {
    parsed: { id, kind: "context", oldLine: oldNum, newLine: newNum, content },
    nextOld: oldNum + 1,
    nextNew: newNum + 1,
    addDelta: 0,
    delDelta: 0,
  };
}

function parseBlockHunks(
  fileId: string,
  lines: readonly string[],
): {
  readonly hunks: readonly DiffHunk[];
  readonly additions: number;
  readonly deletions: number;
} {
  const hunks: DiffHunk[] = [];
  let currentHeader: string | null = null;
  let currentLines: DiffLine[] = [];
  let hunkIdx = -1;
  let lineIdx = 0;
  let oldNum = 0;
  let newNum = 0;
  let additions = 0;
  let deletions = 0;

  const flush = (): void => {
    if (currentHeader !== null) {
      hunks.push({ id: `${fileId}-h${hunkIdx}`, header: currentHeader, lines: currentLines });
    }
  };

  for (const line of lines.slice(1)) {
    const match = HUNK_HEADER_RE.exec(line);
    if (match) {
      flush();
      hunkIdx += 1;
      lineIdx = 0;
      currentHeader = line;
      currentLines = [];
      oldNum = Number(match[1] ?? "0");
      newNum = Number(match[2] ?? "0");
      continue;
    }
    if (currentHeader === null) continue;
    const step = classifyHunkLine(`${fileId}-h${hunkIdx}-l${lineIdx}`, line, oldNum, newNum);
    lineIdx += 1;
    currentLines.push(step.parsed);
    oldNum = step.nextOld;
    newNum = step.nextNew;
    additions += step.addDelta;
    deletions += step.delDelta;
  }
  flush();
  return { hunks, additions, deletions };
}

const BRACE_RENAME_RE = /^(.*)\{([^{}]*)\s+=>\s+([^{}]*)\}(.*)$/;

function resolveRenameStatPath(raw: string): string {
  const brace = BRACE_RENAME_RE.exec(raw);
  if (brace) {
    const merged = `${brace[1] ?? ""}${brace[3] ?? ""}${brace[4] ?? ""}`;
    return unquoteGitPath(merged.replace(/\/+/g, "/").replace(/^\//, ""));
  }
  const arrowIdx = raw.lastIndexOf(" => ");
  if (arrowIdx !== -1) {
    return unquoteGitPath(raw.slice(arrowIdx + 4));
  }
  return unquoteGitPath(raw);
}

function normalizeStatPath(raw: string): string {
  const bQuoteIdx = raw.lastIndexOf(' "b/');
  if (raw.startsWith('"') && bQuoteIdx !== -1) {
    const right = unquoteGitPath(raw.slice(bQuoteIdx + 1));
    return right.startsWith("b/") ? right.slice(2) : right;
  }
  return resolveRenameStatPath(raw);
}

export function parseUnifiedDiff(
  rawDiff: string,
  stats: readonly DiffFileStat[],
): readonly ParsedDiffFile[] {
  const statMap = new Map<string, DiffFileStat>(
    stats.map((item) => [normalizeStatPath(item.path), item]),
  );
  const seen = new Set<string>();
  const parsed: ParsedDiffFile[] = [];

  for (const block of rawDiff.split(DIFF_SPLIT_RE).slice(1)) {
    const lines = block.replace(/\r?\n$/, "").split(/\r?\n/);
    const header = lines[0];
    if (header === undefined) continue;
    const firstHunkIdx = lines.findIndex((ln) => HUNK_HEADER_RE.test(ln));
    const headLines = firstHunkIdx === -1 ? lines : lines.slice(0, firstHunkIdx);
    const path = extractBlockPath(header, headLines);
    const stat = statMap.get(path);
    const fileId = `file-${parsed.length}`;
    const isBinary = headLines.some(
      (ln) => ln.startsWith("Binary files ") || ln === "GIT binary patch",
    );
    const { hunks, additions, deletions } = parseBlockHunks(fileId, lines);
    seen.add(path);
    parsed.push({
      id: fileId,
      path,
      status: stat?.status ?? extractBlockStatus(headLines),
      additions: stat?.additions ?? additions,
      deletions: stat?.deletions ?? deletions,
      isBinary,
      hunks,
    });
  }

  for (const stat of stats) {
    const normPath = normalizeStatPath(stat.path);
    if (!seen.has(normPath)) {
      seen.add(normPath);
      parsed.push({
        id: `file-${parsed.length}`,
        path: normPath,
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
