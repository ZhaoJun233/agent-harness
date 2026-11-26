import type { DiffFileStat } from "./protocol";

const MIN_AB_HEADER_LEN = 5;
const OCTAL_RE = /^[0-7]{3}/;
const ESCAPE_BYTE_MAP: Record<string, number> = {
  "\\": 0x5c,
  '"': 0x22,
  n: 0x0a,
  r: 0x0d,
  t: 0x09,
  b: 0x08,
  f: 0x0c,
};

function decodeEscapedToken(
  raw: string,
  index: number,
): { readonly byte: number; readonly next: number } {
  const octal = OCTAL_RE.exec(raw.slice(index));
  if (octal) {
    return { byte: Number.parseInt(octal[0], 8), next: index + 3 };
  }
  const ch = raw[index] ?? "";
  const mapped = ESCAPE_BYTE_MAP[ch];
  if (mapped !== undefined) {
    return { byte: mapped, next: index + 1 };
  }
  return { byte: ch.charCodeAt(0) & 0xff, next: index + 1 };
}

export function unquoteGitPath(raw: string): string {
  const trimmed = raw.replace(/\t+$/, "");
  if (trimmed.length < 2 || !trimmed.startsWith('"') || !trimmed.endsWith('"')) {
    return trimmed;
  }
  const inner = trimmed.slice(1, -1);
  const bytes: number[] = [];
  const encoder = new TextEncoder();
  let i = 0;
  while (i < inner.length) {
    const ch = inner[i];
    if (ch === "\\" && i + 1 < inner.length) {
      const decoded = decodeEscapedToken(inner, i + 1);
      bytes.push(decoded.byte);
      i = decoded.next;
    } else if (ch !== undefined) {
      bytes.push(...encoder.encode(ch));
      i += 1;
    }
  }
  return new TextDecoder("utf-8").decode(new Uint8Array(bytes));
}

function stripDiffPrefix(rawPath: string, prefix: "a/" | "b/"): string {
  const decoded = unquoteGitPath(rawPath);
  return decoded.startsWith(prefix) ? decoded.slice(2) : decoded;
}

function splitHeaderPath(header: string): string {
  if (header.startsWith('"')) {
    const secondQuote = header.lastIndexOf(' "b/');
    if (secondQuote !== -1) {
      return stripDiffPrefix(header.slice(secondQuote + 1), "b/");
    }
  }
  if (header.startsWith("a/") && (header.length - MIN_AB_HEADER_LEN) % 2 === 0) {
    const mid = 2 + (header.length - MIN_AB_HEADER_LEN) / 2;
    if (header.slice(mid, mid + 3) === " b/" && header.slice(2, mid) === header.slice(mid + 3)) {
      return header.slice(mid + 3);
    }
  }
  const bIdx = header.lastIndexOf(" b/");
  return bIdx !== -1 ? header.slice(bIdx + 3) : unquoteGitPath(header);
}

export function extractBlockPath(header: string, headLines: readonly string[]): string {
  for (const line of headLines) {
    if (line.startsWith("rename to ")) return unquoteGitPath(line.slice(10));
  }
  for (const line of headLines) {
    if (line.startsWith("+++ ") && line !== "+++ /dev/null") {
      return stripDiffPrefix(line.slice(4), "b/");
    }
  }
  for (const line of headLines) {
    if (line.startsWith("--- ") && line !== "--- /dev/null") {
      return stripDiffPrefix(line.slice(4), "a/");
    }
  }
  return splitHeaderPath(header);
}

export function extractBlockStatus(headLines: readonly string[]): DiffFileStat["status"] {
  if (headLines.some((ln) => ln.startsWith("new file mode"))) return "added";
  if (headLines.some((ln) => ln.startsWith("deleted file mode"))) return "deleted";
  if (headLines.some((ln) => ln.startsWith("rename from "))) return "renamed";
  return "modified";
}
