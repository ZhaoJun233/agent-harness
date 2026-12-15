import { useId } from "react";

export type AgentBrand = "claude" | "codex" | "gemini" | "shell" | "custom";

export interface AgentBrandIconProps {
  readonly presetId?: string | null;
  readonly modelName?: string | null;
  readonly size?: number;
  readonly className?: string;
}

export function resolveAgentBrand(presetId?: string | null, modelName?: string | null): AgentBrand {
  const raw = `${presetId ?? ""} ${modelName ?? ""}`.toLowerCase();
  if (
    raw.includes("claude") ||
    raw.includes("anthropic") ||
    raw.includes("sonnet") ||
    raw.includes("opus")
  ) {
    return "claude";
  }
  if (raw.includes("codex") || raw.includes("openai") || raw.includes("gpt-")) {
    return "codex";
  }
  if (raw.includes("gemini") || raw.includes("google")) {
    return "gemini";
  }
  if (raw.includes("shell") || raw.includes("bash") || raw.includes("pwsh")) {
    return "shell";
  }
  return "custom";
}

function ClaudeStarburst({
  size,
  className,
}: {
  readonly size: number;
  readonly className: string;
}) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="#D97757"
      aria-hidden="true"
      data-agent-brand="claude"
      className={`shrink-0 ${className}`}
    >
      <path d="M16.98 3.23 13.7 10.6l6.75-4.36 1.07 1.67-6.98 4.1 7.46 1.38-.36 1.97-7.43-1.45 4.86 6.23-1.58 1.22-4.63-6.43-.88 7.52-1.99-.23.95-7.48-6.45 4.62-1.15-1.62 6.6-4.43-7.48-1.22.32-1.97 7.48 1.28-4.7-6.1 1.59-1.22 4.53 6.27.98-7.42 1.98.27-.98 7.42 6.2-4.72Z" />
    </svg>
  );
}

function OpenAiCodexKnot({
  size,
  className,
}: {
  readonly size: number;
  readonly className: string;
}) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="currentColor"
      aria-hidden="true"
      data-agent-brand="codex"
      className={`shrink-0 ${className}`}
    >
      <path d="M22.28 9.82a5.98 5.98 0 0 0-.52-4.91 6.05 6.05 0 0 0-6.51-2.9A6.07 6.07 0 0 0 4.98 4.18a5.98 5.98 0 0 0-4 2.9 6.05 6.05 0 0 0 .74 7.1 5.98 5.98 0 0 0 .51 4.91 6.05 6.05 0 0 0 6.51 2.9A5.98 5.98 0 0 0 13.26 24a6.06 6.06 0 0 0 5.77-4.21 5.99 5.99 0 0 0 4-2.9 6.06 6.06 0 0 0-.75-7.07Zm-9.02 12.6a4.48 4.48 0 0 1-2.88-1.04l.14-.08 4.78-2.76a.8.8 0 0 0 .39-.68v-6.74l2.02 1.17a.07.07 0 0 1 .04.05v5.58a4.5 4.5 0 0 1-4.49 4.5Zm-9.66-4.13a4.47 4.47 0 0 1-.54-3.01l.14.09 4.78 2.76a.77.77 0 0 0 .78 0l5.84-3.37v2.33a.08.08 0 0 1-.03.06l-4.84 2.79a4.5 4.5 0 0 1-6.13-1.65ZM2.34 7.9a4.49 4.49 0 0 1 2.37-1.97V11.6a.77.77 0 0 0 .39.68l5.81 3.35-2.02 1.17a.08.08 0 0 1-.07 0l-4.83-2.79A4.5 4.5 0 0 1 2.34 7.9Zm16.6 3.86-5.84-3.38 2.02-1.16a.08.08 0 0 1 .07 0l4.83 2.79a4.49 4.49 0 0 1-.68 8.1v-5.67a.79.79 0 0 0-.4-.68Zm2.01-3.02-.14-.09-4.77-2.78a.78.78 0 0 0-.79 0L9.41 9.23V6.9a.07.07 0 0 1 .03-.06l4.83-2.79a4.5 4.5 0 0 1 6.68 4.66ZM8.31 12.86 6.29 11.7a.08.08 0 0 1-.04-.06V6.07a4.5 4.5 0 0 1 7.38-3.45l-.14.08-4.78 2.76a.8.8 0 0 0-.4.68v6.72Zm1.1-2.37 2.6-1.5 2.6 1.5v3l-2.6 1.5-2.6-1.5v-3Z" />
    </svg>
  );
}

function GeminiSparkle({ size, className }: { readonly size: number; readonly className: string }) {
  const gradId = useId();
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      data-agent-brand="gemini"
      className={`shrink-0 ${className}`}
    >
      <defs>
        <linearGradient id={gradId} x1="2" y1="2" x2="22" y2="22" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#4285F4" />
          <stop offset="52%" stopColor="#9B72CB" />
          <stop offset="100%" stopColor="#D96570" />
        </linearGradient>
      </defs>
      <path
        d="M12 2C12.35 7.25 16.75 11.65 22 12C16.75 12.35 12.35 16.75 12 22C11.65 16.75 7.25 12.35 2 12C7.25 11.65 11.65 7.25 12 2Z"
        fill={`url(#${gradId})`}
      />
    </svg>
  );
}

export function AgentBrandIcon({
  presetId,
  modelName,
  size = 15,
  className = "",
}: AgentBrandIconProps) {
  const brand = resolveAgentBrand(presetId, modelName);
  if (brand === "claude") return <ClaudeStarburst size={size} className={className} />;
  if (brand === "codex") return <OpenAiCodexKnot size={size} className={className} />;
  if (brand === "gemini") return <GeminiSparkle size={size} className={className} />;
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.85}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      data-agent-brand={brand}
      className={`shrink-0 text-[var(--text-secondary)] ${className}`}
    >
      <path d="m4 17 6-6-6-6m8 14h8" />
    </svg>
  );
}
