export type MarkdownBlock =
  | { readonly kind: "heading"; readonly level: 1 | 2 | 3; readonly text: string }
  | { readonly kind: "code"; readonly lang: string; readonly content: string }
  | { readonly kind: "list"; readonly ordered: boolean; readonly items: readonly string[] }
  | { readonly kind: "blockquote"; readonly text: string }
  | { readonly kind: "hr" }
  | { readonly kind: "paragraph"; readonly text: string };

export type MarkdownInlineToken =
  | { readonly kind: "text"; readonly value: string }
  | { readonly kind: "bold"; readonly value: string }
  | { readonly kind: "code"; readonly value: string };

const HEADING_RE = /^(#{1,6})\s+(.*)$/;
const FENCE_OPEN_RE = /^(`{3,})(.*)$/;
const ORDERED_ITEM_RE = /^\d+\.\s+(.*)$/;
const UNORDERED_ITEM_RE = /^[-*+]\s+(.*)$/;
const HR_RE = /^(?:---+|\*\*\*+)$/;

function consumeDelimited(
  text: string,
  pos: number,
  marker: "**" | "`",
  kind: "bold" | "code",
): { readonly token: MarkdownInlineToken; readonly nextCursor: number } {
  const step = marker.length;
  const end = text.indexOf(marker, pos + step);
  if (end > pos + step) {
    return { token: { kind, value: text.slice(pos + step, end) }, nextCursor: end + step };
  }
  return { token: { kind: "text", value: marker }, nextCursor: pos + step };
}

function nextMarkerPos(
  text: string,
  cursor: number,
): { readonly pos: number; readonly bold: boolean } {
  const b = text.indexOf("**", cursor);
  const c = text.indexOf("`", cursor);
  if (b < 0 && c < 0) return { pos: -1, bold: false };
  if (b >= 0 && (c < 0 || b <= c)) return { pos: b, bold: true };
  return { pos: c, bold: false };
}

export function parseInlineMarkdown(text: string): readonly MarkdownInlineToken[] {
  const tokens: MarkdownInlineToken[] = [];
  let cursor = 0;
  while (cursor < text.length) {
    const hit = nextMarkerPos(text, cursor);
    if (hit.pos < 0) {
      tokens.push({ kind: "text", value: text.slice(cursor) });
      break;
    }
    if (hit.pos > cursor) tokens.push({ kind: "text", value: text.slice(cursor, hit.pos) });
    const consumed = hit.bold
      ? consumeDelimited(text, hit.pos, "**", "bold")
      : consumeDelimited(text, hit.pos, "`", "code");
    tokens.push(consumed.token);
    cursor = consumed.nextCursor;
  }
  return tokens;
}

function consumeCodeBlock(
  lines: readonly string[],
  startIndex: number,
): { readonly block: MarkdownBlock; readonly nextIndex: number } {
  const first = (lines[startIndex] ?? "").trimStart();
  const match = FENCE_OPEN_RE.exec(first);
  const fenceLen = match?.[1]?.length ?? 3;
  const lang = (match?.[2] ?? "").trim();
  const closeRe = new RegExp(`^\`{${fenceLen},}\\s*$`);
  const body: string[] = [];
  let i = startIndex + 1;
  while (i < lines.length) {
    const line = lines[i] ?? "";
    if (closeRe.test(line.trimStart())) {
      i += 1;
      break;
    }
    body.push(line);
    i += 1;
  }
  return { block: { kind: "code", lang, content: body.join("\n") }, nextIndex: i };
}

function consumeListBlock(
  lines: readonly string[],
  startIndex: number,
  ordered: boolean,
): { readonly block: MarkdownBlock; readonly nextIndex: number } {
  const matcher = ordered ? ORDERED_ITEM_RE : UNORDERED_ITEM_RE;
  const items: string[] = [];
  let i = startIndex;
  while (i < lines.length) {
    const match = matcher.exec((lines[i] ?? "").trimStart());
    if (!match) break;
    items.push(match[1] ?? "");
    i += 1;
  }
  return { block: { kind: "list", ordered, items }, nextIndex: i };
}

function consumeBlockquote(
  lines: readonly string[],
  startIndex: number,
): { readonly block: MarkdownBlock; readonly nextIndex: number } {
  const parts: string[] = [];
  let i = startIndex;
  while (i < lines.length) {
    const trimmed = (lines[i] ?? "").trim();
    if (!trimmed.startsWith(">")) break;
    parts.push(trimmed.replace(/^>\s?/, ""));
    i += 1;
  }
  return { block: { kind: "blockquote", text: parts.join(" ") }, nextIndex: i };
}

function isBlockBoundary(trimmed: string): boolean {
  return (
    !trimmed ||
    trimmed.startsWith("```") ||
    HEADING_RE.test(trimmed) ||
    trimmed.startsWith(">") ||
    ORDERED_ITEM_RE.test(trimmed) ||
    UNORDERED_ITEM_RE.test(trimmed) ||
    HR_RE.test(trimmed)
  );
}

function consumeParagraph(
  lines: readonly string[],
  startIndex: number,
): { readonly block: MarkdownBlock; readonly nextIndex: number } {
  const buf: string[] = [];
  let i = startIndex;
  while (i < lines.length) {
    const line = lines[i] ?? "";
    if (isBlockBoundary(line.trim())) break;
    buf.push(line);
    i += 1;
  }
  return { block: { kind: "paragraph", text: buf.join(" ") }, nextIndex: i };
}

function parseNextBlock(
  lines: readonly string[],
  index: number,
): { readonly block: MarkdownBlock | null; readonly nextIndex: number } {
  const trimmed = (lines[index] ?? "").trim();
  if (!trimmed) return { block: null, nextIndex: index + 1 };
  if (trimmed.startsWith("```")) return consumeCodeBlock(lines, index);
  if (HR_RE.test(trimmed)) return { block: { kind: "hr" }, nextIndex: index + 1 };
  const heading = HEADING_RE.exec(trimmed);
  if (heading) {
    const level = Math.min(3, (heading[1] ?? "#").length) as 1 | 2 | 3;
    return { block: { kind: "heading", level, text: heading[2] ?? "" }, nextIndex: index + 1 };
  }
  if (trimmed.startsWith(">")) return consumeBlockquote(lines, index);
  if (ORDERED_ITEM_RE.test(trimmed)) return consumeListBlock(lines, index, true);
  if (UNORDERED_ITEM_RE.test(trimmed)) return consumeListBlock(lines, index, false);
  return consumeParagraph(lines, index);
}

export function parseMarkdownBlocks(source: string): readonly MarkdownBlock[] {
  const lines = source.split(/\r?\n/);
  const blocks: MarkdownBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const step = parseNextBlock(lines, i);
    if (step.block) blocks.push(step.block);
    i = step.nextIndex;
  }
  return blocks;
}
