import { useEffect, useRef, useState } from "react";
import { clampDesignCardMaxHeight } from "../hooks/inspectorTabLayout";
import type { PreviewFreeSize } from "../hooks/layoutPrefsSchema";
import type { PreviewSessionHandle } from "../hooks/usePreviewSession";
import {
  type DesignElementSelection,
  type DesignNoteResponse,
  PREVIEW_VIEWPORT_PRESETS,
} from "../types/designMode";
import type { DesignAssets } from "../types/protocol";
import { DesignSelectionCard } from "./DesignSelectionCard";
import { PreviewHeaderControls } from "./PreviewHeaderControls";
import { PreviewViewportStage } from "./PreviewViewportStage";

export interface PreviewBrowserTabProps {
  readonly preview: PreviewSessionHandle;
  readonly hasWorkspace: boolean;
  readonly focusedTerminalRunning?: boolean;
  readonly previewFreeSize?: PreviewFreeSize;
  readonly designCardCollapsed?: boolean;
  readonly designCardHeight?: number;
  readonly onCommitPreviewFreeSize?: (size: PreviewFreeSize) => void;
  readonly onResetPreviewFreeSize?: () => void;
  readonly onToggleDesignCardCollapsed?: () => void;
  readonly onCommitDesignCardHeight?: (heightPx: number, containerHeightPx: number) => void;
  readonly onResetDesignCardHeight?: () => void;
  readonly onInsertSnippetToTerminal?: (text: string) => unknown;
  readonly onCreateDesignTask?: (title: string, prompt: string, assets: DesignAssets) => void;
  readonly onSendToGoalDraft?: (
    res: DesignNoteResponse,
    selection: DesignElementSelection,
    userNote: string,
  ) => void;
}

export function PreviewBrowserTab(props: PreviewBrowserTabProps) {
  const { preview, hasWorkspace, onInsertSnippetToTerminal, onCreateDesignTask } = props;
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [secondaryOpen, setSecondaryOpen] = useState(true);
  const [containerHeight, setContainerHeight] = useState(0);

  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const measure = (): void => {
      if (el.clientHeight > 0) setContainerHeight(el.clientHeight);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const activePreset =
    PREVIEW_VIEWPORT_PRESETS.find((item) => item.id === preview.viewportPreset) ??
    PREVIEW_VIEWPORT_PRESETS[0];
  const cardMaxHeight = clampDesignCardMaxHeight(containerHeight);

  return (
    <div ref={rootRef} className="flex min-h-0 flex-1 flex-col overflow-hidden bg-[var(--bg-card)]">
      <PreviewHeaderControls
        preview={preview}
        hasWorkspace={hasWorkspace}
        secondaryOpen={secondaryOpen}
        onToggleSecondary={() => setSecondaryOpen((v) => !v)}
      />

      {preview.error && (
        <div className="border-b border-rose-500/30 bg-[var(--cta-danger-bg)] px-3 py-1.5 text-2xs text-[var(--state-danger)]">
          {preview.error}
        </div>
      )}

      {activePreset && (
        <PreviewViewportStage
          preview={preview}
          preset={activePreset}
          hasWorkspace={hasWorkspace}
          freeSize={props.previewFreeSize}
          onCommitFreeSize={props.onCommitPreviewFreeSize}
          onResetFreeSize={props.onResetPreviewFreeSize}
        />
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
          collapsed={props.designCardCollapsed}
          height={props.designCardHeight}
          maxHeight={cardMaxHeight}
          onToggleCollapse={props.onToggleDesignCardCollapsed}
          onCommitHeight={
            props.onCommitDesignCardHeight
              ? (h) => props.onCommitDesignCardHeight?.(h, containerHeight)
              : undefined
          }
          onResetHeight={props.onResetDesignCardHeight}
          onToggleCaptureWithCdp={preview.setCaptureWithCdp}
          onNavigate={preview.navigateHierarchy}
          onClear={preview.clearSelection}
          onSubmitNote={preview.submitDesignNote}
          onInsertSnippetToTerminal={onInsertSnippetToTerminal}
          onCreateDesignTask={onCreateDesignTask}
          onSendToGoalDraft={props.onSendToGoalDraft}
        />
      )}
    </div>
  );
}
