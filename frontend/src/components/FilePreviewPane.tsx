import { useState } from "react";
import {
  type MarkdownBlock,
  parseInlineMarkdown,
  parseMarkdownBlocks,
} from "../types/markdownPreview";
import type { WorkspaceFilePreviewResponse } from "../types/requests";
import { CopyIcon, LockIcon, TerminalIcon } from "./Icons";

export interface FilePreviewPaneProps {
  readonly preview: WorkspaceFilePreviewResponse | null;
  readonly loading: boolean;
  readonly onInsertToTerminal?: (relPath: string) => void;
}

function renderInlineText(text: string, prefix: string) {
  const tokens = parseInlineMarkdown(text);
  let cursor = 0;
  return tokens.map((tok) => {
    const key = `${prefix}-${tok.kind}-${cursor}`;
    cursor += tok.value.length + 1;
    if (tok.kind === "bold") return <strong key={key}>{tok.value}</strong>;
    if (tok.kind === "code") {
      return (
        <code
          key={key}
          className="rounded bg-[var(--bg-elevated)] px-1 py-0.5 font-mono text-[0.9em]"
        >
          {tok.value}
        </code>
      );
    }
    return <span key={key}>{tok.value}</span>;
  });
}

function renderListBlock(ordered: boolean, items: readonly string[], blockKey: string) {
  const ListTag = ordered ? "ol" : "ul";
  const listClass = ordered ? "list-decimal" : "list-disc";
  const entries = items.map((text, pos) => ({ id: `${blockKey}-${pos}-${text}`, text }));
  return (
    <ListTag
      key={blockKey}
      className={`${listClass} space-y-1 pl-5 text-xs text-[var(--text-secondary)]`}
    >
      {entries.map((item) => (
        <li key={item.id}>{renderInlineText(item.text, item.id)}</li>
      ))}
    </ListTag>
  );
}

function renderMarkdownBlock(block: MarkdownBlock, blockKey: string) {
  if (block.kind === "heading") {
    const cls =
      block.level === 1
        ? "text-sm font-bold text-[var(--text-primary)]"
        : block.level === 2
          ? "text-xs font-semibold text-[var(--text-primary)]"
          : "text-xs font-medium text-[var(--text-secondary)]";
    return (
      <p key={blockKey} className={cls}>
        {renderInlineText(block.text, blockKey)}
      </p>
    );
  }
  if (block.kind === "code") {
    return (
      <pre
        key={blockKey}
        className="overflow-x-auto rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-terminal)] p-2.5 font-mono text-2xs text-[var(--text-primary)]"
      >
        {block.content}
      </pre>
    );
  }
  if (block.kind === "list") return renderListBlock(block.ordered, block.items, blockKey);
  if (block.kind === "blockquote") {
    return (
      <blockquote
        key={blockKey}
        className="border-l-2 border-[var(--state-running)] pl-3 text-xs text-[var(--text-secondary)] italic"
      >
        {renderInlineText(block.text, blockKey)}
      </blockquote>
    );
  }
  if (block.kind === "hr") {
    return <hr key={blockKey} className="border-[var(--border-hairline)]" />;
  }
  return (
    <p key={blockKey} className="text-xs leading-relaxed text-[var(--text-primary)]">
      {renderInlineText(block.text, blockKey)}
    </p>
  );
}

function PreviewBody({
  preview,
  isMarkdown,
  mdRendered,
}: {
  readonly preview: WorkspaceFilePreviewResponse;
  readonly isMarkdown: boolean;
  readonly mdRendered: boolean;
}) {
  if (preview.redacted) {
    return (
      <div className="m-4 rounded-xl border border-amber-500/40 bg-amber-500/10 p-4 text-xs">
        <div className="flex items-center gap-2 font-semibold text-[var(--state-warning)]">
          <LockIcon className="h-4 w-4" />
          <span>敏感凭据文件已受保护脱敏</span>
        </div>
        <p className="mt-1.5 text-2xs text-[var(--text-secondary)]">
          出于密钥安全策略，不展示明文内容，仅保留路径与文件大小（{preview.size} B）。
        </p>
      </div>
    );
  }
  if (preview.is_binary) {
    return (
      <div className="flex flex-1 items-center justify-center p-6 text-xs text-[var(--text-muted)]">
        二进制文件（{preview.size} B），已跳过文本预览。
      </div>
    );
  }
  const content = preview.content ?? "";
  if (isMarkdown && mdRendered) {
    const blocks = parseMarkdownBlocks(content).map((block, offset) => ({
      block,
      key: `${preview.rel_path}-blk-${offset}`,
    }));
    return (
      <div className="flex-1 space-y-2.5 overflow-y-auto p-4">
        {blocks.map((entry) => renderMarkdownBlock(entry.block, entry.key))}
      </div>
    );
  }
  const rows = content.split("\n").map((text, pos) => ({ lineNo: pos + 1, text }));
  return (
    <div className="flex-1 overflow-auto bg-[var(--bg-terminal)] py-2 font-mono text-xs leading-5">
      {rows.map((row) => (
        <div
          key={`${preview.rel_path}:${row.lineNo}`}
          className="flex whitespace-pre hover:bg-[var(--bg-elevated)]/40"
        >
          <span className="w-10 shrink-0 select-none border-r border-[var(--border-hairline)] pr-2 text-right text-2xs text-[var(--text-muted)] tabular-nums">
            {row.lineNo}
          </span>
          <span className="flex-1 px-3 text-[var(--text-primary)]">{row.text}</span>
        </div>
      ))}
    </div>
  );
}

export function FilePreviewPane({ preview, loading, onInsertToTerminal }: FilePreviewPaneProps) {
  const [copied, setCopied] = useState(false);
  const [mdRendered, setMdRendered] = useState(true);

  if (loading) {
    return (
      <div className="flex flex-1 items-center justify-center text-xs text-[var(--text-muted)]">
        正在读取文件...
      </div>
    );
  }
  if (!preview) {
    return (
      <div className="flex flex-1 items-center justify-center p-6 text-center text-xs text-[var(--text-muted)]">
        从左侧文件树选择文件即可只读预览，或点击按钮将路径直接插入当前聚焦终端。
      </div>
    );
  }

  const isMarkdown =
    preview.language_hint === "markdown" || preview.rel_path.toLowerCase().endsWith(".md");
  const handleCopy = (): void => {
    void navigator.clipboard
      ?.writeText(preview.rel_path)
      .then(() => {
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1200);
      })
      .catch(() => {});
  };

  return (
    <div className="flex min-w-0 flex-1 flex-col overflow-hidden bg-[var(--bg-canvas)]">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-hairline)] bg-[var(--bg-chrome)] px-3 py-1.5">
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate font-mono text-2xs font-medium text-[var(--text-primary)]">
            {preview.rel_path}
          </span>
          <span className="shrink-0 rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 font-mono text-3xs text-[var(--text-muted)]">
            {preview.language_hint} · {preview.line_count} 行
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {isMarkdown && !preview.redacted && !preview.is_binary && (
            <button
              type="button"
              onClick={() => setMdRendered((prev) => !prev)}
              className="rounded border border-[var(--border-subtle)] px-1.5 py-0.5 text-3xs text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)]"
            >
              {mdRendered ? "原文" : "排版"}
            </button>
          )}
          <button
            type="button"
            onClick={handleCopy}
            className="inline-flex items-center gap-1 rounded border border-[var(--border-subtle)] px-1.5 py-0.5 text-3xs text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)]"
          >
            <CopyIcon className="h-3 w-3" />
            {copied ? "已复制" : "复制路径"}
          </button>
          {onInsertToTerminal && (
            <button
              type="button"
              onClick={() => onInsertToTerminal(preview.rel_path)}
              className="inline-flex items-center gap-1 rounded bg-[var(--cta-primary-bg)] px-2 py-0.5 text-3xs font-medium text-[var(--cta-primary-fg)] hover:opacity-90"
            >
              <TerminalIcon className="h-3 w-3" />
              插入聚焦终端
            </button>
          )}
        </div>
      </div>

      {preview.truncated && (
        <div className="border-b border-amber-500/30 bg-amber-500/10 px-3 py-1 text-3xs text-[var(--state-warning)]">
          文件超出 256 KB / 2000 行只读上限，已截断展示前部分内容。
        </div>
      )}

      <PreviewBody preview={preview} isMarkdown={isMarkdown} mdRendered={mdRendered} />
    </div>
  );
}
