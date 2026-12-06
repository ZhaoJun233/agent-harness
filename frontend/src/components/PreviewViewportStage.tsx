import { useEffect, useRef, useState } from "react";
import { DEFAULT_PREVIEW_FREE_SIZE } from "../hooks/inspectorTabLayout";
import type { PreviewFreeSize } from "../hooks/layoutPrefsSchema";
import type { PreviewSessionHandle } from "../hooks/usePreviewSession";
import type { PreviewViewportPresetMeta } from "../types/designMode";
import { PreviewFreeformHandle } from "./PreviewFreeformHandle";

export interface PreviewViewportStageProps {
  readonly preview: PreviewSessionHandle;
  readonly preset: PreviewViewportPresetMeta;
  readonly hasWorkspace: boolean;
  readonly freeSize?: PreviewFreeSize;
  readonly onCommitFreeSize?: (next: PreviewFreeSize) => void;
  readonly onResetFreeSize?: () => void;
}

export function computeViewportScale(stageWidth: number, targetWidth: number): number {
  if (stageWidth <= 0 || targetWidth <= 0) return 1;
  const available = Math.max(160, stageWidth - 24);
  return Math.min(1, Math.max(0.25, available / targetWidth));
}

function EmptyPreviewPrompt(opts: {
  readonly preview: PreviewSessionHandle;
  readonly hasWorkspace: boolean;
}) {
  const { preview, hasWorkspace } = opts;
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
      <p className="text-xs font-medium text-[var(--text-primary)]">
        连接本地运行中的前端服务以启用页面预览与 Design Mode
      </p>
      <p className="max-w-xs text-2xs text-[var(--text-muted)]">
        仅允许本机回环地址（localhost / 127.0.0.1），支持 Vite HMR 与 DOM/CSS 可视化拾取。
      </p>
      {preview.detectedPorts.length > 0 ? (
        <div className="flex flex-wrap justify-center gap-1.5">
          {preview.detectedPorts.map((item) => (
            <button
              key={item.port}
              type="button"
              disabled={!hasWorkspace || preview.connecting}
              onClick={() => void preview.connect(item.url)}
              className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-card)] px-2.5 py-1 font-mono text-2xs text-[var(--text-primary)] hover:bg-[var(--bg-elevated)] disabled:opacity-45"
            >
              {`${item.label} :${item.port}`}
            </button>
          ))}
        </div>
      ) : (
        <button
          type="button"
          disabled={!hasWorkspace || preview.probingPorts}
          onClick={() => void preview.probePorts()}
          className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-card)] px-3 py-1.5 text-2xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-elevated)] disabled:opacity-45"
        >
          {preview.probingPorts ? "探测中..." : "探测本机端口"}
        </button>
      )}
    </div>
  );
}

function buildViewportLayout(
  preset: PreviewViewportPresetMeta,
  stageWidth: number,
  hasSession: boolean,
) {
  if (!hasSession) {
    return {
      stageClass: "flex min-h-0 flex-1 bg-[var(--bg-canvas)]",
      shellStyle: undefined,
      shellClass: "h-full w-full overflow-hidden",
      innerStyle: undefined,
      innerClass: "h-full w-full",
    };
  }
  if (preset.width === null || preset.height === null) {
    return {
      stageClass: "min-h-0 flex-1 overflow-hidden bg-[var(--bg-canvas)]",
      shellStyle: undefined,
      shellClass: "h-full w-full overflow-hidden",
      innerStyle: undefined,
      innerClass: "h-full w-full",
    };
  }
  const scale = computeViewportScale(stageWidth, preset.width);
  return {
    stageClass:
      "flex min-h-0 flex-1 items-start justify-center overflow-auto bg-[var(--bg-canvas)] p-3",
    shellStyle: {
      width: `${Math.round(preset.width * scale)}px`,
      height: `${Math.round(preset.height * scale)}px`,
    },
    shellClass:
      "shrink-0 overflow-hidden rounded-lg border border-[var(--border-subtle)] bg-white shadow-lg",
    innerStyle: {
      width: `${preset.width}px`,
      height: `${preset.height}px`,
      transform: `scale(${scale})`,
      transformOrigin: "top left",
    },
    innerClass: undefined,
  };
}

export function PreviewViewportStage(props: PreviewViewportStageProps) {
  const { preview, preset, hasWorkspace } = props;
  const stageRef = useRef<HTMLDivElement | null>(null);
  const [stageWidth, setStageWidth] = useState(0);
  const [localFreeSize, setLocalFreeSize] = useState(DEFAULT_PREVIEW_FREE_SIZE);

  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const measure = (): void => {
      if (el.clientWidth > 0) setStageWidth(el.clientWidth);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  if (preview.session && preset.id === "free") {
    const activeSize = props.freeSize ?? localFreeSize;
    return (
      <div
        ref={stageRef}
        className="flex min-h-0 flex-1 items-start justify-start overflow-auto bg-[var(--bg-canvas)] p-3"
      >
        <PreviewFreeformHandle
          size={activeSize}
          onCommitSize={props.onCommitFreeSize ?? setLocalFreeSize}
          onResetSize={props.onResetFreeSize ?? (() => setLocalFreeSize(DEFAULT_PREVIEW_FREE_SIZE))}
        >
          <iframe
            key={`${preview.session.session_id}:${preview.reloadNonce}`}
            ref={preview.iframeRef}
            src={preview.session.proxy_url}
            title="本地页面预览"
            onLoad={preview.onIframeLoad}
            className="h-full w-full border-0 bg-white"
          />
        </PreviewFreeformHandle>
      </div>
    );
  }

  const layout = buildViewportLayout(preset, stageWidth, preview.session !== null);

  return (
    <div ref={stageRef} className={layout.stageClass}>
      {!preview.session ? (
        <EmptyPreviewPrompt preview={preview} hasWorkspace={hasWorkspace} />
      ) : (
        <div style={layout.shellStyle} className={layout.shellClass}>
          <div style={layout.innerStyle} className={layout.innerClass}>
            <iframe
              key={`${preview.session.session_id}:${preview.reloadNonce}`}
              ref={preview.iframeRef}
              src={preview.session.proxy_url}
              title="本地页面预览"
              onLoad={preview.onIframeLoad}
              className="h-full w-full border-0 bg-white"
            />
          </div>
        </div>
      )}
    </div>
  );
}
