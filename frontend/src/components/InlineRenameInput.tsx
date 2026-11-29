import { type KeyboardEvent, useEffect, useRef, useState } from "react";
import { MAX_AGENT_ALIAS_LENGTH } from "../hooks/useAgentAliases";

export interface InlineRenameInputProps {
  readonly initialValue: string;
  readonly placeholder?: string;
  readonly ariaLabel?: string;
  readonly className?: string;
  readonly onCommit: (value: string) => void;
  readonly onCancel: () => void;
}

export function isImeComposingKeyEvent(
  event: { readonly keyCode?: number; readonly nativeEvent?: { readonly isComposing?: boolean } },
  refComposing: boolean,
): boolean {
  return refComposing || Boolean(event.nativeEvent?.isComposing) || event.keyCode === 229;
}

export function InlineRenameInput({
  initialValue,
  placeholder,
  ariaLabel = "重命名 Agent",
  className = "",
  onCommit,
  onCancel,
}: InlineRenameInputProps) {
  const [draft, setDraft] = useState(initialValue);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const composingRef = useRef(false);
  const settledRef = useRef(false);

  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.focus();
    el.select();
  }, []);

  const finishCommit = (): void => {
    if (settledRef.current) return;
    settledRef.current = true;
    onCommit(draft);
  };

  const finishCancel = (): void => {
    if (settledRef.current) return;
    settledRef.current = true;
    onCancel();
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLInputElement>): void => {
    if (e.key === "Escape") {
      if (isImeComposingKeyEvent(e, composingRef.current)) return;
      e.preventDefault();
      e.stopPropagation();
      finishCancel();
      return;
    }
    if (e.key === "Enter") {
      if (isImeComposingKeyEvent(e, composingRef.current)) return;
      e.preventDefault();
      e.stopPropagation();
      finishCommit();
    }
  };

  return (
    <input
      ref={inputRef}
      type="text"
      aria-label={ariaLabel}
      maxLength={MAX_AGENT_ALIAS_LENGTH}
      value={draft}
      placeholder={placeholder}
      onChange={(e) => setDraft(e.target.value)}
      onCompositionStart={() => {
        composingRef.current = true;
      }}
      onCompositionEnd={() => {
        composingRef.current = false;
      }}
      onKeyDown={handleKeyDown}
      onBlur={finishCommit}
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      className={`min-w-0 rounded border border-[var(--state-running)] bg-[var(--bg-canvas)] px-1.5 py-0.5 text-xs text-[var(--text-primary)] outline-none ${className}`}
    />
  );
}
