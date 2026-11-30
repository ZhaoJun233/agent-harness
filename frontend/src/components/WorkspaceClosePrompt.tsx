import { useEffect, useRef, useState } from "react";
import { isTabDirty } from "../hooks/editorTabsState";
import type { CodeEditorHandle } from "../hooks/useCodeEditor";

async function saveDrafts(editor: CodeEditorHandle, wsId: string): Promise<boolean> {
  for (const tab of editor.tabsFor(wsId).filter(isTabDirty)) {
    if (!(await editor.saveTab(tab.key, false, wsId))) return false;
  }
  return true;
}

export function useWorkspaceClosePrompt(
  editor: CodeEditorHandle,
  close: (id: string) => Promise<unknown>,
  rootFor: (wsId: string) => string | undefined,
) {
  const [id, setId] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const target = id ? rootFor(id) : undefined;
  useEffect(() => {
    if (target && !dialog.current?.open) dialog.current?.showModal();
  }, [target]);
  const request = (wsId: string) => {
    if (editor.tabsFor(wsId).some((t) => t.saving || isTabDirty(t))) {
      setId(wsId);
      setFailed(false);
    } else void editor.guardClose(wsId, false, () => close(wsId));
  };
  const finish = async (wsId: string, discard: boolean) => {
    if (submitting || editor.tabsFor(wsId).some((t) => t.saving)) return;
    setSubmitting(true);
    try {
      if (!discard && !(await saveDrafts(editor, wsId))) {
        setFailed(true);
        return;
      }
      await editor.guardClose(wsId, discard, () => close(wsId));
      setId(null);
    } finally {
      setSubmitting(false);
    }
  };
  const saving = submitting || (id !== null && editor.tabsFor(id).some((t) => t.saving));
  return {
    request,
    dialog: id && target && (
      <dialog
        ref={dialog}
        aria-label="关闭仓库"
        onCancel={(e) => (submitting ? e.preventDefault() : setId(null))}
        className="m-auto max-w-lg rounded-md bg-[var(--bg-card)] p-4 text-sm text-[var(--text-primary)] backdrop:bg-black/50"
      >
        <p className="break-all">关闭仓库 {target}？</p>
        <p role="status" className="my-3">
          {saving
            ? "文件正在保存，请稍候。"
            : failed
              ? "未能保存所有文件，仓库仍然打开。"
              : "此仓库有未保存的修改。"}
        </p>
        <div className="flex flex-wrap justify-end gap-4">
          <button type="button" disabled={submitting} onClick={() => setId(null)}>
            取消
          </button>
          <button type="button" disabled={saving} onClick={() => void finish(id, true)}>
            放弃修改并关闭
          </button>
          <button type="button" disabled={saving} onClick={() => void finish(id, false)}>
            保存并关闭
          </button>
        </div>
      </dialog>
    ),
  };
}
