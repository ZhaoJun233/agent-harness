// @vitest-environment happy-dom
import { undo } from "@codemirror/commands";
import { EditorView } from "@codemirror/view";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CodeEditorPane } from "../src/components/CodeEditorPane";
import { useWorkspaceClosePrompt } from "../src/components/WorkspaceClosePrompt";
import { type CodeEditorApi, useCodeEditor } from "../src/hooks/useCodeEditor";

const ids = ["A", "B"];
const read: CodeEditorApi["readWorkspaceFile"] = async (ws) => ({
  rel_path: "README.md",
  worktree_id: null,
  content: `${ws}\r\nsecond\r\n`,
  editable: true,
  size: 11,
  line_count: 2,
  redacted: false,
  is_binary: false,
  truncated: false,
  language_hint: "text",
  etag: "v",
  mtime_ns: 0,
  readonly_reason: null,
});
const write = vi.fn<CodeEditorApi["writeWorkspaceFile"]>();
const close = vi.fn(async (_id: string) => true);
const api = { readWorkspaceFile: read, writeWorkspaceFile: write };

function Harness({ ws }: { readonly ws: string }) {
  const editor = useCodeEditor({
    workspaceId: ws,
    sourceWorktreeId: null,
    openWorkspaceIds: ids,
    api,
  });
  const request = useWorkspaceClosePrompt(editor, close, (id) => `repo-${id}`);
  return (
    <>
      <button type="button" onClick={() => void editor.openFile("README.md")}>
        open
      </button>
      <button type="button" onClick={() => request.request("A")}>
        close A
      </button>
      <CodeEditorPane editor={editor} aliases={{}} slots={[]} />
      {request.dialog}
    </>
  );
}
let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  write.mockReset();
  close.mockClear();
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});
const render = (ws: string) => act(async () => root.render(<Harness ws={ws} />));
const click = async (text: string) => {
  const btn = Array.from(host.querySelectorAll("button")).find(
    (b) => b.textContent === text || b.getAttribute("aria-label") === text,
  );
  if (!btn) throw new Error(`Button not found: ${text}`);
  await act(async () => btn.click());
};
function view() {
  const node = host.querySelector(".cm-content");
  const v = node && EditorView.findFromDOM(node as HTMLElement);
  if (!v) throw new Error("Missing editor");
  return v;
}
async function open(ws: string) {
  await render(ws);
  await click("open");
  await vi.waitFor(() => expect(host.querySelector(".cm-content")).not.toBeNull());
}
async function edit() {
  await act(async () => view().dispatch({ changes: { from: 0, insert: "x" } }));
}

it("locks only the closing workspace and permits editing and saving again after refusal", async () => {
  let refuse = () => {};
  close.mockReturnValueOnce(
    new Promise<boolean>((resolve) => {
      refuse = () => resolve(false);
    }),
  );
  await open("A");
  await click("close A");
  expect(view().contentDOM.contentEditable).toBe("false");
  await open("B");
  expect(view().contentDOM.contentEditable).toBe("true");
  await act(async () => refuse());
  await render("A");
  expect(view().contentDOM.contentEditable).toBe("true");
  await edit();
  write.mockResolvedValueOnce({
    rel_path: "README.md",
    worktree_id: null,
    size: 12,
    line_count: 2,
    etag: "v2",
    mtime_ns: 1,
  });
  await click("保存 (Ctrl+S)");
  expect(write).toHaveBeenCalledWith("A", expect.objectContaining({ content: "xA\r\nsecond\r\n" }));
});

it("scopes discard and undo to their workspace even for identical tab keys", async () => {
  await open("B");
  await edit();
  await open("A");
  await edit();
  await click("关闭 README.md");
  expect(host.querySelector("[role=alert]")).not.toBeNull();
  await render("B");
  expect(host.querySelector("[role=alert]")).toBeNull();
  await act(async () => {
    undo(view());
  });
  expect(view().state.sliceDoc()).toBe("xB\r\nsecond\r\n");
  await render("A");
  expect(view().state.sliceDoc()).toBe("xA\r\nsecond\r\n");
});

it("cancels, handles save failure and saves a background draft preserving CRLF before closing", async () => {
  await open("A");
  await edit();
  await render("B");
  await click("close A");
  expect(host.querySelector("dialog")?.textContent).toContain("repo-A");
  await click("取消");
  expect(close).not.toHaveBeenCalled();
  write.mockRejectedValueOnce(new Error("conflict"));
  await click("close A");
  await click("保存并关闭");
  expect(close).not.toHaveBeenCalled();
  expect(host.textContent).toContain("未能保存");
  write.mockResolvedValueOnce({
    rel_path: "README.md",
    worktree_id: null,
    size: 12,
    line_count: 2,
    etag: "v2",
    mtime_ns: 1,
  });
  await click("保存并关闭");
  expect(close).toHaveBeenCalledWith("A");
  expect(write).toHaveBeenLastCalledWith(
    "A",
    expect.objectContaining({
      content: "xA\r\nsecond\r\n",
      expected_etag: "v",
      force_overwrite: false,
    }),
  );
});
