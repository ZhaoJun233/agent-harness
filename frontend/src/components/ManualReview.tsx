import { useEffect, useRef, useState } from "react";
import { useManualReview } from "../hooks/useManualReview";

export function ManualReview(props: { readonly workspaceId: string; readonly agentId: string }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        title="最近一次手动验证输出"
        className="ui-transition rounded px-1.5 py-0.5 text-2xs text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)]"
        onClick={() => setOpen(true)}
      >
        回看
      </button>
      {open && <ReviewDialog {...props} close={() => setOpen(false)} />}
    </>
  );
}

function ReviewDialog(props: {
  readonly workspaceId: string;
  readonly agentId: string;
  readonly close: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const { review, message } = useManualReview(props.workspaceId, props.agentId);
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  return (
    <dialog
      ref={dialog}
      onClose={props.close}
      aria-label="手动验证回看"
      className="m-auto w-3/4 rounded border border-[var(--border-hairline)] bg-[var(--bg-chrome)] p-3 text-xs text-[var(--text-primary)] backdrop:bg-black/40"
    >
      <div className="mb-2 flex items-center justify-between">
        手动验证回看 · {props.agentId} · 只读快照
        <button type="button" onClick={props.close}>
          关闭回看
        </button>
      </div>
      {review?.truncated && (
        <p className="text-[var(--state-warning)]">输出已截断，仅保留末尾 131072 个字符</p>
      )}
      {review?.text ? (
        <pre className="max-h-[70vh] overflow-auto whitespace-pre-wrap break-all select-text">
          {review.text}
        </pre>
      ) : (
        message
      )}
    </dialog>
  );
}
