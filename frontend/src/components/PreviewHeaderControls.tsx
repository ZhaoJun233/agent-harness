import type { FormEvent } from "react";
import { guardFormEnter } from "../hooks/useKeymap";
import type { PreviewSessionHandle } from "../hooks/usePreviewSession";
import { PREVIEW_VIEWPORT_PRESETS } from "../types/designMode";
import { ChevronIcon } from "./Icons";
import { StatusDot } from "./StatusDot";

const RECENT_DATALIST_ID = "ah-preview-recent-urls";

function PreviewSecondaryBar({
  preview,
  hasWorkspace,
}: {
  readonly preview: PreviewSessionHandle;
  readonly hasWorkspace: boolean;
}) {
  return (
    <div
      data-preview-secondary-bar="true"
      className="flex flex-wrap items-center justify-between gap-2 pt-0.5"
    >
      <div className="flex flex-wrap items-center gap-1">
        <button
          type="button"
          disabled={!hasWorkspace || preview.probingPorts}
          onClick={() => void preview.probePorts()}
          className="ui-transition rounded bg-[var(--bg-canvas)]/80 px-2 py-0.5 text-2xs text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] disabled:opacity-45"
        >
          {preview.probingPorts ? "探测中..." : "探测端口"}
        </button>
        {preview.detectedPorts.map((item) => (
          <button
            key={item.port}
            type="button"
            disabled={!hasWorkspace || preview.connecting}
            onClick={() => void preview.connect(item.url)}
            className="ui-transition rounded bg-[var(--bg-canvas)]/75 px-2 py-0.5 font-mono text-2xs text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] disabled:opacity-45"
          >
            {`${item.label} :${item.port}`}
          </button>
        ))}
      </div>

      <div className="inline-flex items-center gap-0.5 rounded-md bg-[var(--bg-canvas)]/75 p-0.5">
        {PREVIEW_VIEWPORT_PRESETS.map((item) => (
          <button
            key={item.id}
            type="button"
            aria-pressed={preview.viewportPreset === item.id}
            onClick={() => preview.setViewportPreset(item.id)}
            className={`ui-transition rounded px-2 py-0.5 text-2xs font-medium ${
              preview.viewportPreset === item.id
                ? "bg-[var(--bg-elevated)] text-[var(--text-primary)]"
                : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            }`}
          >
            {item.label}
          </button>
        ))}
      </div>
    </div>
  );
}

export function PreviewHeaderControls(opts: {
  readonly preview: PreviewSessionHandle;
  readonly hasWorkspace: boolean;
  readonly secondaryOpen: boolean;
  readonly onToggleSecondary: () => void;
}) {
  const { preview, hasWorkspace, secondaryOpen, onToggleSecondary } = opts;
  const bridgeTone = preview.session ? (preview.bridgeReady ? "completed" : "warning") : "idle";
  const handleSubmit = (e: FormEvent): void => {
    e.preventDefault();
    if (!hasWorkspace || preview.connecting) return;
    void preview.connect();
  };

  return (
    <div className="flex flex-col gap-1.5 border-b border-[var(--border-hairline)] bg-[var(--bg-chrome)] px-3 py-1.5">
      <form
        onKeyDown={guardFormEnter}
        onSubmit={handleSubmit}
        className="flex items-center gap-1.5"
      >
        <input
          type="text"
          aria-label="本地预览地址"
          list={RECENT_DATALIST_ID}
          value={preview.urlInput}
          onChange={(e) => preview.setUrlInput(e.target.value)}
          placeholder="http://127.0.0.1:5173"
          className="min-w-0 flex-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 py-1 font-mono text-2xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)]"
        />
        <datalist id={RECENT_DATALIST_ID}>
          {preview.recentUrls.map((url) => (
            <option key={url} value={url} />
          ))}
        </datalist>
        <button
          type="submit"
          disabled={!hasWorkspace || preview.connecting}
          className="shrink-0 rounded-md bg-[var(--cta-primary-bg)] px-2.5 py-1 text-2xs font-semibold text-[var(--cta-primary-fg)] hover:opacity-90 disabled:opacity-45"
        >
          {preview.connecting ? "连接中..." : "连接"}
        </button>
        {preview.session && (
          <>
            <button
              type="button"
              onClick={preview.reload}
              className="shrink-0 rounded-md border border-[var(--border-subtle)] px-2 py-1 text-2xs text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
            >
              刷新
            </button>
            <button
              type="button"
              onClick={() => void preview.disconnect()}
              className="shrink-0 rounded-md border border-rose-500/40 bg-[var(--cta-danger-bg)] px-2 py-1 text-2xs text-[var(--state-danger)] hover:opacity-90"
            >
              断开
            </button>
          </>
        )}
        <button
          type="button"
          aria-pressed={preview.designMode}
          disabled={!preview.session}
          onClick={preview.toggleDesignMode}
          className={`ui-transition inline-flex shrink-0 items-center gap-1.5 rounded-md border px-2 py-1 text-2xs font-medium disabled:opacity-45 ${
            preview.designMode
              ? "border-[var(--state-running)] bg-[var(--state-running)]/15 text-[var(--state-running)]"
              : "border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
          }`}
        >
          <StatusDot
            tone={bridgeTone}
            sizeClass="h-1.5 w-1.5"
            label={preview.bridgeReady ? "Design Mode 桥接已就绪" : "Design Mode 桥接未就绪"}
          />
          <span>Design Mode</span>
        </button>
        <button
          type="button"
          data-testid="toggle-preview-secondary"
          aria-expanded={secondaryOpen}
          aria-label="切换端口与视口工具条"
          title={secondaryOpen ? "收起端口与视口选项" : "展开端口与视口选项"}
          onClick={onToggleSecondary}
          className="shrink-0 rounded-md border border-[var(--border-subtle)] p-1 text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
        >
          <ChevronIcon
            className={`h-3 w-3 transition-transform ${secondaryOpen ? "rotate-90" : ""}`}
          />
        </button>
      </form>

      {secondaryOpen && <PreviewSecondaryBar preview={preview} hasWorkspace={hasWorkspace} />}
    </div>
  );
}
