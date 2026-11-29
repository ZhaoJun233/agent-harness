const PLAIN_SAFE_PATH_RE = /^[A-Za-z0-9._/@:+-]+$/;

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      return true;
    }
  }
  return false;
}

/**
 * 将工作区相对路径格式化为安全的交互终端入参；含换行或控制字符时返回 null 拒绝注入。
 */
export function formatSafeTerminalPathToken(relPath: string): string | null {
  if (!relPath || hasControlChars(relPath)) {
    return null;
  }
  if (PLAIN_SAFE_PATH_RE.test(relPath)) {
    return `${relPath} `;
  }
  const escaped = relPath.replace(/'/g, "'\\''");
  return `'${escaped}' `;
}
