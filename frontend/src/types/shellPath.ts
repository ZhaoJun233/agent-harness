const PLAIN_SAFE_PATH_RE = /^[A-Za-z0-9._/@:+-]+$/;
const DEFAULT_SNIPPET_MAX_CHARS = 160;

function isTerminalControlCode(code: number): boolean {
  return code < 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029;
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    if (isTerminalControlCode(value.charCodeAt(i))) {
      return true;
    }
  }
  return false;
}

function formatBareSafePath(relPath: string): string | null {
  if (!relPath || hasControlChars(relPath)) {
    return null;
  }
  if (PLAIN_SAFE_PATH_RE.test(relPath)) {
    return relPath;
  }
  const escaped = relPath.replace(/'/g, "'\\''");
  return `'${escaped}'`;
}

/**
 * 清洗并截断单行终端回流片段，彻底移除 C0/C1 控制字符与 Unicode 换行分隔符，防止 PTY 自动执行或终端注入。
 */
export function sanitizeTerminalSnippet(
  raw: string,
  maxChars: number = DEFAULT_SNIPPET_MAX_CHARS,
): string {
  let out = "";
  for (let i = 0; i < raw.length; i += 1) {
    out += isTerminalControlCode(raw.charCodeAt(i)) ? " " : raw[i];
  }
  const collapsed = out.replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxChars) {
    return collapsed;
  }
  const keep = Math.max(0, maxChars - 3);
  return `${collapsed.slice(0, keep).trimEnd()}...`;
}

export function ensureSingleLineTerminalText(raw: string): string | null {
  if (!raw || hasControlChars(raw)) {
    return null;
  }
  return raw;
}

/**
 * 将工作区相对路径格式化为安全的交互终端入参；含换行或控制字符时返回 null 拒绝注入。
 */
export function formatSafeTerminalPathToken(relPath: string): string | null {
  const safePath = formatBareSafePath(relPath);
  return safePath === null ? null : `${safePath} `;
}

export function formatCodeSelectionRef(
  relPath: string,
  startLine: number,
  endLine: number,
  snippet: string,
): string | null {
  const safePath = formatBareSafePath(relPath);
  if (safePath === null || !Number.isFinite(startLine) || !Number.isFinite(endLine)) {
    return null;
  }
  const lo = Math.max(1, Math.trunc(Math.min(startLine, endLine)));
  const hi = Math.max(lo, Math.trunc(Math.max(startLine, endLine)));
  const lineRange = lo === hi ? `L${lo}` : `L${lo}-L${hi}`;
  const cleanSnippet = sanitizeTerminalSnippet(snippet);
  return cleanSnippet ? `@${safePath}:${lineRange} ${cleanSnippet} ` : `@${safePath}:${lineRange} `;
}

export function formatDiffLineRef(
  relPath: string,
  lineNo: number | null,
  kind: string,
  content: string,
): string | null {
  const safePath = formatBareSafePath(relPath);
  if (safePath === null) {
    return null;
  }
  const lineTag =
    lineNo !== null && Number.isFinite(lineNo) && lineNo > 0 ? `:L${Math.trunc(lineNo)}` : "";
  const prefix = kind === "add" ? "+" : kind === "del" ? "-" : "";
  const cleanSnippet = sanitizeTerminalSnippet(content);
  const body = cleanSnippet ? `${prefix}${cleanSnippet}` : "";
  return body ? `@${safePath}${lineTag} ${body} ` : `@${safePath}${lineTag} `;
}
