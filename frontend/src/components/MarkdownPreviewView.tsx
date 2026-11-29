import {
  type MarkdownBlock,
  parseInlineMarkdown,
  parseMarkdownBlocks,
} from "../types/markdownPreview";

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

export function MarkdownPreviewView({
  relPath,
  content,
}: {
  readonly relPath: string;
  readonly content: string;
}) {
  const blocks = parseMarkdownBlocks(content).map((block, offset) => ({
    block,
    key: `${relPath}-blk-${offset}`,
  }));
  return (
    <div className="flex-1 space-y-2.5 overflow-y-auto p-4">
      {blocks.map((entry) => renderMarkdownBlock(entry.block, entry.key))}
    </div>
  );
}
