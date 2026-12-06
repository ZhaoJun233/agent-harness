import { lazy, Suspense, useState } from "react";
import type { EditorTab } from "../hooks/editorTabsState";
import { formatAgentWithId } from "../hooks/useAgentAliases";
import type { CodeEditorHandle } from "../hooks/useCodeEditor";
import type { AgentSlotState } from "../types/protocol";
import { formatCodeSelectionRef } from "../types/shellPath";
import { EditorHeaderBar, type EditorScopeControl } from "./CodeEditorChrome";
import type { EditorSelectionInfo } from "./CodeMirrorSurface";
import { EditorBanners } from "./EditorBanners";
import { EditorTabBar } from "./EditorTabBar";
import { LockIcon } from "./Icons";
import { MarkdownPreviewView } from "./MarkdownPreviewView";

const LazyCodeMirrorSurface = lazy(() => import("./CodeMirrorSurface"));
const ACTIVE_WT_STATUSES = new Set<AgentSlotState["status"]>([
  "RUNNING",
  "VERIFYING",
  "WAITING_APPROVAL",
]);

export interface CodeEditorPaneProps {
  readonly editor: CodeEditorHandle;
  readonly slots: readonly AgentSlotState[];
  readonly aliases: Readonly<Record<string, string>>;
  readonly scopeControl?: EditorScopeControl;
  readonly closeActiveSignal?: number;
  readonly onInsertToTerminal?: (relPath: string) => void;
  readonly onInsertSnippetToTerminal?: (token: string) => void;
}

function EditorBody({
  tab,
  closing,
  isMarkdown,
  mdPreview,
  onChange,
  onSave,
  onSelectionChange,
}: {
  readonly tab: EditorTab;
  readonly closing: boolean;
  readonly isMarkdown: boolean;
  readonly mdPreview: boolean;
  readonly onChange: (next: string) => void;
  readonly onSave: () => void;
  readonly onSelectionChange: (sel: EditorSelectionInfo | null) => void;
}) {
  if (tab.redacted) {
    return (
      <div className="m-4 rounded-xl border border-amber-500/40 bg-amber-500/10 p-4 text-xs">
        <div className="flex items-center gap-2 font-semibold text-[var(--state-warning)]">
          <LockIcon className="h-4 w-4" />
          <span>敏感凭据文件已受保护脱敏</span>
        </div>
        <p className="mt-1.5 text-2xs text-[var(--text-secondary)]">
          出于密钥安全策略，禁止查看与写入明文内容，仅保留路径与文件大小（{tab.size} B）。
        </p>
      </div>
    );
  }
  if (tab.isBinary) {
    return (
      <div className="flex flex-1 items-center justify-center p-6 text-xs text-[var(--text-muted)]">
        二进制文件（{tab.size} B），已跳过文本编辑与预览。
      </div>
    );
  }
  const showMdPreview = isMarkdown && mdPreview;
  return (
    <>
      {showMdPreview && <MarkdownPreviewView relPath={tab.relPath} content={tab.draftContent} />}
      <div
        data-testid="codemirror-host-wrapper"
        className={showMdPreview ? "hidden" : "flex min-h-0 flex-1 flex-col"}
      >
        <Suspense
          fallback={
            <div className="flex flex-1 items-center justify-center text-xs text-[var(--text-muted)]">
              正在加载编辑器...
            </div>
          }
        >
          <LazyCodeMirrorSurface
            docKey={`${tab.key}:${tab.revision}`}
            value={tab.draftContent}
            languageHint={tab.languageHint}
            relPath={tab.relPath}
            editable={tab.editable && !closing}
            onChange={onChange}
            onSave={onSave}
            onSelectionChange={onSelectionChange}
          />
        </Suspense>
      </div>
    </>
  );
}

export function CodeEditorPane(props: CodeEditorPaneProps) {
  const tab = props.editor.activeTab;
  return (
    <ScopedEditorPane
      key={JSON.stringify([props.editor.workspaceId, tab?.key, tab?.revision])}
      {...props}
    />
  );
}

function resolveRunningAgentLabel(
  tab: EditorTab | null,
  slots: readonly AgentSlotState[],
  aliases: Readonly<Record<string, string>>,
): string | null {
  if (!tab?.worktreeId) return null;
  const slot = slots.find(
    (s) => s.worktree_id === tab.worktreeId && ACTIVE_WT_STATUSES.has(s.status),
  );
  return slot ? formatAgentWithId(slot.agent_id, aliases) : null;
}

function ScopedEditorPane({
  editor,
  slots,
  aliases,
  scopeControl,
  closeActiveSignal,
  onInsertToTerminal,
  onInsertSnippetToTerminal,
}: CodeEditorPaneProps) {
  const [copied, setCopied] = useState(false);
  const [mdPreview, setMdPreview] = useState(false);
  const [selection, setSelection] = useState<EditorSelectionInfo | null>(null);
  const tab = editor.activeTab;
  const runningAgentLabel = resolveRunningAgentLabel(tab, slots, aliases);

  const copyRelPath = (): void => {
    if (!tab) return;
    void navigator.clipboard
      ?.writeText(tab.relPath)
      .then(() => {
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1200);
      })
      .catch(() => {});
  };

  const sendSelection = (): void => {
    if (!tab || !selection || !onInsertSnippetToTerminal) return;
    const token = formatCodeSelectionRef(
      tab.relPath,
      selection.startLine,
      selection.endLine,
      selection.text,
    );
    if (token) onInsertSnippetToTerminal(token);
  };

  const isMarkdown = Boolean(
    tab && (tab.languageHint === "markdown" || tab.relPath.toLowerCase().endsWith(".md")),
  );
  const onInsertPath =
    tab && onInsertToTerminal ? () => onInsertToTerminal(tab.relPath) : undefined;
  const onSendSelection = selection && onInsertSnippetToTerminal ? sendSelection : undefined;

  return (
    <div className="flex min-w-0 flex-1 flex-col overflow-hidden bg-[var(--bg-canvas)]">
      <EditorTabBar
        tabs={editor.tabs}
        activeTabKey={editor.activeTabKey}
        closeActiveSignal={closeActiveSignal}
        onSelectTab={editor.selectTab}
        onCloseTab={editor.closeTab}
        onCloseTabs={editor.closeTabs}
      />
      {(tab !== null || scopeControl !== undefined) && (
        <EditorHeaderBar
          tab={tab}
          scopeControl={scopeControl}
          copied={copied}
          mdPreview={mdPreview}
          selection={selection}
          onCopy={copyRelPath}
          onToggleMd={() => setMdPreview((prev) => !prev)}
          onSave={() => tab && void editor.saveTab(tab.key, false)}
          onInsertPath={onInsertPath}
          onSendSelection={onSendSelection}
        />
      )}
      {editor.error && (
        <div className="border-b border-rose-500/30 bg-[var(--cta-danger-bg)] px-3 py-1 text-2xs text-[var(--state-danger)]">
          {editor.error}
        </div>
      )}
      {!tab ? (
        <div className="flex flex-1 items-center justify-center p-6 text-center text-xs text-[var(--text-muted)]">
          {editor.loadingKey
            ? "正在读取文件..."
            : "从左侧文件树选择文件即可打开多标签编辑，支持 Ctrl+S 保存与选区回流聚焦终端。"}
        </div>
      ) : (
        <>
          <EditorBanners
            tab={tab}
            runningAgentLabel={runningAgentLabel}
            onReload={() => void editor.reloadTab(tab.key)}
            onForceSave={() => void editor.saveTab(tab.key, true)}
          />
          <EditorBody
            tab={tab}
            closing={editor.closing}
            isMarkdown={isMarkdown}
            mdPreview={mdPreview}
            onChange={(next) => editor.updateDraft(tab.key, next)}
            onSave={() => void editor.saveTab(tab.key, false)}
            onSelectionChange={setSelection}
          />
        </>
      )}
    </div>
  );
}
