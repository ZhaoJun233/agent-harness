interface CloseConfirmModalProps {
  readonly open: boolean;
  readonly busy: boolean;
  readonly onCancel: () => void;
  readonly onConfirmForceClose: () => Promise<void>;
}

export function CloseConfirmModal({
  open,
  busy,
  onCancel,
  onConfirmForceClose,
}: CloseConfirmModalProps) {
  if (!open) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-xs">
      <div className="w-full max-w-md rounded-2xl border border-rose-500/40 bg-slate-900 p-5 shadow-2xl">
        <h2 className="text-sm font-semibold text-slate-100">仍有 Agent 正在执行</h2>
        <p className="mt-2 text-xs leading-relaxed text-slate-300">
          当前仍有运行中、验收中或待审批的终端进程。直接关闭窗口将强杀所有活跃子进程树并中断任务。
        </p>
        <div className="mt-5 flex justify-end gap-2">
          <button
            type="button"
            disabled={busy}
            onClick={onCancel}
            className="rounded-lg border border-slate-700 bg-slate-800 px-3.5 py-1.5 text-xs text-slate-200 hover:bg-slate-700 disabled:opacity-50"
          >
            继续运行
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => void onConfirmForceClose()}
            className="rounded-lg bg-rose-600 px-4 py-1.5 text-xs font-semibold text-white hover:bg-rose-500 disabled:opacity-50"
          >
            {busy ? "正在清理..." : "强制停止并退出"}
          </button>
        </div>
      </div>
    </div>
  );
}
