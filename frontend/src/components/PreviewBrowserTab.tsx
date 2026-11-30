import type { FormEvent } from "react";
import type { PreviewSessionHandle } from "../hooks/usePreviewSession";
import { PREVIEW_VIEWPORT_PRESETS } from "../types/designMode";
import { DesignSelectionCard } from "./DesignSelectionCard";
import { PreviewViewportStage } from "./PreviewViewportStage";
import { StatusDot } from "./StatusDot";

export interface PreviewBrowserTabProps {
  readonly preview: PreviewSessionHandle;
  readonly hasWorkspace: boolean;
  readonly focusedTerminalRunning?: boolean;
  readonly onInsertSnippetToTerminal?: (text: string) => unknown;
  readonly onCreateDesignTask?: (title: string, prompt: string, assets: DesignAssets) => void;
}

const RECENT_DATALIST_ID = "ah-preview-recent-urls";

function PreviewHeaderControls(opts: {
  readonly preview: PreviewSessionHandle;
  readonly hasWorkspace: boolean;
}) {
  const { preview, hasWorkspace } = opts;
  const bridgeTone = preview.session ? (preview.bridgeReady ? "completed" : "warning") : "idle";
  const handleSubmit = (e: FormEvent): void => {
    e.preventDefault();
    if (!hasWorkspace || preview.connecting) return;
    void preview.connect();
  };

  return (
    <div className="flex flex-col gap-1.5 border-b border-[var(--border-hairline)] bg-[var(--bg-chrome)] px-3 py-2">
      <form onSubmit={handleSubmit} className="flex items-center gap-1.5">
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
      </form>

      <div className="flex flex-wrap items-center gap-1">
        <button
          type="button"
          disabled={!hasWorkspace || preview.probingPorts}
          onClick={() => void preview.probePorts()}
          className="rounded border border-[var(--border-subtle)] px-1.5 py-0.5 text-3xs text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] disabled:opacity-45"
        >
          {preview.probingPorts ? "探测中..." : "探测端口"}
        </button>
        {preview.detectedPorts.map((item) => (
          <button
            key={item.port}
            type="button"
            disabled={!hasWorkspace || preview.connecting}
            onClick={() => void preview.connect(item.url)}
            className="rounded border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-1.5 py-0.5 font-mono text-3xs text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] disabled:opacity-45"
          >
            {`${item.label} :${item.port}`}
          </button>
        ))}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
        <div className="inline-flex items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-canvas)] p-0.5">
          {PREVIEW_VIEWPORT_PRESETS.map((item) => (
            <button
              key={item.id}
              type="button"
              aria-pressed={preview.viewportPreset === item.id}
              onClick={() => preview.setViewportPreset(item.id)}
              className={`rounded px-2 py-0.5 text-3xs font-medium transition ${
                preview.viewportPreset === item.id
                  ? "bg-[var(--bg-elevated)] text-[var(--text-primary)]"
                  : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              }`}
            >
              {item.label}
            </button>
          ))}
        </div>

        <button
          type="button"
          aria-pressed={preview.designMode}
          disabled={!preview.session}
          onClick={preview.toggleDesignMode}
          className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-2xs font-medium transition disabled:opacity-45 ${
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
      </div>
    </div>
  );
}

export function PreviewBrowserTab(props: PreviewBrowserTabProps) {
  const { preview, hasWorkspace, onInsertSnippetToTerminal, onCreateDesignTask } = props;
  const activePreset =
    PREVIEW_VIEWPORT_PRESETS.find((item) => item.id === preview.viewportPreset) ??
    PREVIEW_VIEWPORT_PRESETS[0];

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-[var(--bg-card)]">
      <PreviewHeaderControls preview={preview} hasWorkspace={hasWorkspace} />

      {preview.error && (
        <div className="border-b border-rose-500/30 bg-[var(--cta-danger-bg)] px-3 py-1.5 text-2xs text-[var(--state-danger)]">
          {preview.error}
        </div>
      )}

      {activePreset && (
        <PreviewViewportStage preview={preview} preset={activePreset} hasWorkspace={hasWorkspace} />
      )}

      {preview.selection && (
        <DesignSelectionCard
          selection={preview.selection}
          consoleErrors={preview.consoleErrors}
          savingNote={preview.savingNote}
          noteFeedback={preview.noteFeedback}
          cdpStatus={preview.cdpStatus}
          captureWithCdp={preview.captureWithCdp}
          focusedTerminalRunning={props.focusedTerminalRunning}
          onToggleCaptureWithCdp={preview.setCaptureWithCdp}
          onNavigate={preview.navigateHierarchy}
          onClear={preview.clearSelection}
          onSubmitNote={preview.submitDesignNote}
          onInsertSnippetToTerminal={onInsertSnippetToTerminal}
          onCreateDesignTask={onCreateDesignTask}
        />
      )}
    </div>
  );
}

import type { DesignAssets } from "../types/protocol";
