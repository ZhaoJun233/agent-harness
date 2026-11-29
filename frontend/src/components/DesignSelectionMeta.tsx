import { useState } from "react";
import type { BridgeHierarchyDirection, DesignElementSelection } from "../types/designMode";

const MAX_STYLE_CHIPS = 10;

export function DesignSelectionMeta(opts: {
  readonly selection: DesignElementSelection;
  readonly mergedErrors: readonly string[];
  readonly savingNote: boolean;
  readonly onNavigate: (direction: BridgeHierarchyDirection, index?: number) => void;
}) {
  const { selection, mergedErrors, savingNote, onNavigate } = opts;
  const [errorsExpanded, setErrorsExpanded] = useState(false);

  const styleEntries = Object.entries(selection.computedStyles)
    .filter(([, val]) => val.trim().length > 0)
    .slice(0, MAX_STYLE_CHIPS);
  const crumbItems = selection.breadcrumbs.map((crumb, idx) => ({
    crumb,
    idx,
    key: selection.breadcrumbs.slice(0, idx + 1).join(" > "),
  }));

  return (
    <>
      {crumbItems.length > 0 && (
        <div className="flex flex-wrap items-center gap-1 font-mono text-3xs text-[var(--text-muted)]">
          {crumbItems.map(({ crumb, idx, key }) => (
            <span key={key} className="inline-flex items-center gap-1">
              {idx > 0 && <span aria-hidden="true">›</span>}
              <button
                type="button"
                disabled={savingNote}
                onClick={() => onNavigate("index", idx)}
                className="rounded px-1 py-0.5 hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] disabled:opacity-40"
              >
                {crumb}
              </button>
            </span>
          ))}
        </div>
      )}

      {styleEntries.length > 0 && (
        <div className="flex flex-wrap gap-1">
          {styleEntries.map(([prop, value]) => (
            <span
              key={prop}
              className="rounded bg-[var(--bg-canvas)] px-1.5 py-0.5 font-mono text-3xs text-[var(--text-secondary)]"
            >
              {`${prop}: ${value}`}
            </span>
          ))}
        </div>
      )}

      {mergedErrors.length > 0 && (
        <div className="rounded border border-amber-500/35 bg-amber-500/10 px-2 py-1 text-3xs">
          <button
            type="button"
            aria-expanded={errorsExpanded}
            onClick={() => setErrorsExpanded((v) => !v)}
            className="flex w-full items-center justify-between font-medium text-[var(--state-warning)]"
          >
            <span>{`页面报错 (${mergedErrors.length})`}</span>
            <span>{errorsExpanded ? "收起" : "展开"}</span>
          </button>
          {errorsExpanded && (
            <ul className="mt-1 max-h-20 space-y-0.5 overflow-y-auto font-mono text-[var(--text-primary)]">
              {mergedErrors.map((errText) => (
                <li key={errText} className="break-all">
                  {errText}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </>
  );
}
