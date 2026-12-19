import { useEffect, useState } from "react";

const isTauriRuntime = () => typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

export interface WindowControlsProps {
  readonly onClose?: () => void;
  readonly forceVisible?: boolean;
}

async function runWindowAction(
  action: "minimize" | "toggleMaximize" | "close",
): Promise<boolean | null> {
  if (!isTauriRuntime()) return null;
  const win = (await import("@tauri-apps/api/window")).getCurrentWindow();
  if (action === "minimize") {
    await win.minimize();
    return null;
  }
  if (action === "toggleMaximize") {
    await win.toggleMaximize();
    return win.isMaximized();
  }
  await win.close();
  return null;
}

export function WindowControls(props: WindowControlsProps) {
  const visible = props.forceVisible ?? isTauriRuntime();
  const [maximized, setMaximized] = useState(false);

  useEffect(() => {
    if (!isTauriRuntime()) return;
    let active = true;
    let unlisten: (() => void) | null = null;
    void import("@tauri-apps/api/window")
      .then(async (mod) => {
        const win = mod.getCurrentWindow();
        const initial = await win.isMaximized();
        if (active) setMaximized(initial);
        const stop = await win.onResized(() => {
          void win.isMaximized().then((next) => {
            if (active) setMaximized(next);
          });
        });
        if (active) unlisten = stop;
        else stop();
      })
      .catch(() => {});
    return () => {
      active = false;
      unlisten?.();
    };
  }, []);

  if (!visible) return null;

  const handleMinimize = (): void => {
    void runWindowAction("minimize").catch(() => {});
  };
  const handleToggleMaximize = (): void => {
    void runWindowAction("toggleMaximize")
      .then((next) => {
        if (next !== null) setMaximized(next);
      })
      .catch(() => {});
  };
  const handleClose = (): void => {
    if (props.onClose) {
      props.onClose();
      return;
    }
    void runWindowAction("close").catch(() => {});
  };

  return (
    <div data-window-controls="true" className="flex shrink-0 items-center gap-0.5 pl-1">
      <button
        type="button"
        aria-label="最小化窗口"
        title="最小化"
        onClick={handleMinimize}
        className="ui-transition inline-flex h-7 w-7 items-center justify-center rounded-md text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
      >
        <svg viewBox="0 0 12 12" className="h-3 w-3" aria-hidden="true">
          <path d="M2 6h8" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" />
        </svg>
      </button>
      <button
        type="button"
        aria-label={maximized ? "还原窗口" : "最大化窗口"}
        title={maximized ? "还原" : "最大化"}
        onClick={handleToggleMaximize}
        className="ui-transition inline-flex h-7 w-7 items-center justify-center rounded-md text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
      >
        {maximized ? (
          <svg viewBox="0 0 12 12" className="h-3 w-3" fill="none" aria-hidden="true">
            <rect
              x="2"
              y="3.5"
              width="6.5"
              height="6.5"
              rx="1"
              stroke="currentColor"
              strokeWidth="1.2"
            />
            <path
              d="M4 3.5V2.5a1 1 0 0 1 1-1h4.5a1 1 0 0 1 1 1V7a1 1 0 0 1-1 1H8.5"
              stroke="currentColor"
              strokeWidth="1.2"
            />
          </svg>
        ) : (
          <svg viewBox="0 0 12 12" className="h-3 w-3" fill="none" aria-hidden="true">
            <rect
              x="2.25"
              y="2.25"
              width="7.5"
              height="7.5"
              rx="1.2"
              stroke="currentColor"
              strokeWidth="1.2"
            />
          </svg>
        )}
      </button>
      <button
        type="button"
        aria-label="关闭窗口"
        title="关闭"
        onClick={handleClose}
        className="ui-transition inline-flex h-7 w-7 items-center justify-center rounded-md text-[var(--text-secondary)] hover:bg-rose-600 hover:text-white"
      >
        <svg viewBox="0 0 12 12" className="h-3 w-3" aria-hidden="true">
          <path
            d="M2.5 2.5l7 7M9.5 2.5l-7 7"
            stroke="currentColor"
            strokeWidth="1.25"
            strokeLinecap="round"
          />
        </svg>
      </button>
    </div>
  );
}
