import type { AgentOsPreset } from "../types/agentOs";
import type { DesignElementSelection, DesignNoteResponse } from "../types/designMode";
import type { SettingsDefaults } from "../types/settingsDefaults";
import { type GoalDraftStore, initialDraft } from "./useGoalDraft";

const LOCAL_PATH = /^(?:file:\/\/|[a-z]:[\\/]|\\\\|~[\\/]|\/)/i;

const REDACT_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [
    /\b((?:proxy-)?authorization\b["']?[ \t]*[:=][ \t]*)(?:\[REDACTED\]|"[^"\n]*"|'[^'\n]*'|[^\n]+)/gi,
    "$1[REDACTED]",
  ],
  [/(["'])(?:file:\/\/|[a-z]:[\\/]|\\\\|~[\\/]|\/)[^\n]*?\1/gi, "$1[LOCAL_PATH]$1"],
  [/\bfile:\/\/[^\s"'`<>)]*/gi, "[LOCAL_PATH]"],
  [
    /("(?:access_token|refresh_token|api_key|api-key|apikey|password|passwd|ticket|ws_ticket|secret|token|authorization|client_secret)"\s*:\s*")[^"]*(")/gi,
    "$1[REDACTED]$2",
  ],
  [
    /\b((?:__(?:lockbay|harness)_preview_(?:token|auth(?:_\d+)?)|access_token|api_key|password|ticket|ws_ticket|secret|token|lockbay_token|lockbay_proc_token|anthropic_auth_token|openai_api_key|gemini_api_key|aws_secret_access_key)=)[^&\s#;"'<>]+/gi,
    "$1[REDACTED]",
  ],
  [
    /\b((?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|password|passwd|secret|token|ticket|ws_ticket|authorization|credential)\b\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;"'<>&#]+)/gi,
    "$1[REDACTED]",
  ],
  [/\b(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1[REDACTED]"],
  [/\blbp_[A-Za-z0-9_-]+/g, "[REDACTED]"],
  [/\bsk-[A-Za-z0-9_-]{12,}\b/g, "[REDACTED_KEY]"],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "[REDACTED]"],
  [/(^|[^A-Za-z0-9_])([A-Za-z]:[\\/][^\s"'`<>,;)]*)/g, "$1[LOCAL_PATH]"],
  [/\\\\[^\s"'`<>,;)]+/g, "[LOCAL_PATH]"],
  [/~[/\\][^\s"'`<>,;)]*/g, "[LOCAL_PATH]"],
  [
    /(^|[\s("'`=:,@[：])(\/(?:Users|home|root|etc|var|tmp|opt|private|mnt|srv|usr|proc)\/[^\s"'`<>,;)]*)/g,
    "$1[LOCAL_PATH]",
  ],
];

function stripControlSequences(raw: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional ANSI/OSC control stripping
  const noOsc = raw.replace(/\x1b\][\s\S]*?(?:\x07|\x1b\\|\u009c|$)/g, "");
  // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional ANSI CSI stripping
  const noCsi = noOsc.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");
  return noCsi.replace(/\p{Cc}/gu, (ch) => (ch === "\n" || ch === "\t" ? ch : ""));
}

function redactDesignText(raw: string): string {
  let out = stripControlSequences(raw);
  for (const [pattern, replacement] of REDACT_RULES) {
    out = out.replace(pattern, replacement);
  }
  return out.trim();
}

export function buildDesignGoalDraftSnippet(
  selection: DesignElementSelection,
  userNote: string,
  noteRes?: DesignNoteResponse | null,
): string {
  const lines: string[] = [];
  const noteText = redactDesignText(userNote);
  if (noteText) lines.push(noteText);
  const hint = selection.sourceHint;
  let target = redactDesignText(hint?.componentName ?? selection.selector);
  if (hint) {
    const file = stripControlSequences(hint.fileName).trim();
    const source = LOCAL_PATH.test(file) ? "[LOCAL_PATH]" : redactDesignText(file);
    target += ` (${source}${hint.lineNumber !== null ? `:${hint.lineNumber}` : ""})`;
  }
  lines.push(`目标元素：${target}`);
  if (noteRes?.rel_path) {
    lines.push(`参考批注：@${redactDesignText(noteRes.rel_path)}`);
  }
  if (noteRes?.screenshot_rel_path) {
    lines.push(`参考截图：@${redactDesignText(noteRes.screenshot_rel_path)}`);
  }
  return lines.join("\n");
}

function concatDraftText(prevText: string, snippet: string): string {
  if (prevText.length === 0) return snippet;
  if (prevText.endsWith("\n\n")) return `${prevText}${snippet}`;
  if (prevText.endsWith("\n")) return `${prevText}\n${snippet}`;
  return `${prevText}\n\n${snippet}`;
}

export function appendTextToNewGoalDraft(
  store: GoalDraftStore,
  workspaceId: string,
  snippet: string,
  presets: readonly AgentOsPreset[],
  defaults?: SettingsDefaults | null,
): void {
  const safeSnippet = redactDesignText(snippet);
  if (!safeSnippet) return;
  const key = JSON.stringify([workspaceId, null]);
  const existing = store.get(key);
  const nextText = concatDraftText(existing?.text ?? "", safeSnippet);
  if (existing) {
    store.update(key, { ...existing, text: nextText });
    return;
  }
  const base = initialDraft({ workspaceId, presets, defaults });
  store.update(key, { ...base, text: nextText });
}
