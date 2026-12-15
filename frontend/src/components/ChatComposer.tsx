import { useEffect, useState } from "react";
import type {
  AgentOsGoal,
  AgentOsPreset,
  AgentOsProcess,
  PermissionMode,
  SkillSummary,
} from "../types/agentOs";
import type { CreateGoalPayload, ProcessUsage } from "../types/agentOsPayloads";
import { BudgetRing, ComposerModelControls } from "./ComposerModelControls";
import { ComposerPlusMenu } from "./ComposerPlusMenu";
import { TerminalIcon } from "./Icons";
import { PermissionModePopover } from "./PermissionModePopover";

export interface ChatComposerProps {
  readonly workspaceName: string | null;
  readonly branch: string | null;
  readonly presets: readonly AgentOsPreset[];
  readonly skills: readonly SkillSummary[];
  readonly activeGoal: AgentOsGoal | null;
  readonly processes: readonly AgentOsProcess[];
  readonly rootUsage: ProcessUsage | null;
  readonly submitting: boolean;
  readonly onCreateGoal: (payload: CreateGoalPayload) => Promise<unknown>;
  readonly onSendMessage: (content: string) => Promise<unknown>;
  readonly onUpdatePermission: (mode: PermissionMode, effort?: string | null) => Promise<unknown>;
  readonly onOpenCli: (procId?: string) => void;
}

function resolveComposerPlaceholder(workspaceName: string | null, hasGoal: boolean): string {
  if (!workspaceName) return "打开本地仓库后即可发起对话...";
  return hasGoal
    ? "向当前 Root 会话继续提问或下发指令..."
    : "描述你的目标，按 Enter 发送（Shift+Enter 换行）...";
}

function ComposerFooterStrip(props: {
  readonly workspaceName: string | null;
  readonly branch: string | null;
  readonly isolation: string;
  readonly refDirCount: number;
  readonly processes: readonly AgentOsProcess[];
  readonly onOpenCli: (procId?: string) => void;
}) {
  return (
    <div
      data-composer-footer-strip="true"
      className="mt-1.5 flex items-center justify-between gap-2 px-1 text-3xs text-[var(--text-muted)]"
    >
      <span className="truncate">
        lockbayd · {props.workspaceName ?? "未打开工作区"} ·{" "}
        {props.isolation === "worktree" ? "隔离 Worktree" : "主工作区"}
        {props.branch ? ` · ${props.branch}` : ""}
        {props.refDirCount > 0 ? ` · ${props.refDirCount} 只读参考` : ""}
      </span>
      <select
        aria-label="切换直达进程或槽位"
        defaultValue=""
        onChange={(e) => {
          if (e.target.value) props.onOpenCli(e.target.value);
          e.target.value = "";
        }}
        className="shrink-0 bg-transparent text-3xs text-[var(--text-muted)] hover:text-[var(--text-primary)] focus:outline-none"
      >
        <option value="">↪ 进程 / 槽位</option>
        {props.processes.map((proc) => (
          <option key={proc.process_id} value={proc.process_id}>
            {proc.kind} · {proc.process_id}
          </option>
        ))}
      </select>
    </div>
  );
}

export function ChatComposer(props: ChatComposerProps) {
  const { activeGoal, presets, workspaceName, submitting } = props;
  const defaultPreset = presets.find((p) => p.available) ?? presets[0] ?? null;
  const [draft, setDraft] = useState("");
  const [presetId, setPresetId] = useState(() => defaultPreset?.preset_id ?? "claude");
  const [effort, setEffort] = useState(() => defaultPreset?.reasoning_effort ?? "high");
  const [permMode, setPermMode] = useState<PermissionMode>("auto");
  const [refDirs, setRefDirs] = useState<readonly string[]>([]);

  const currentPreset = presets.find((p) => p.preset_id === presetId) ?? defaultPreset ?? null;
  const rootProc = props.processes.find((p) => p.kind === "root");
  const effectivePerm = activeGoal?.permission_mode ?? permMode;
  const effectiveIsolation = activeGoal?.isolation_mode ?? "worktree";

  useEffect(() => {
    if (defaultPreset && !presets.some((p) => p.preset_id === presetId)) {
      setPresetId(defaultPreset.preset_id);
      setEffort(defaultPreset.reasoning_effort ?? "high");
    }
  }, [defaultPreset, presetId, presets]);

  const submit = async (): Promise<void> => {
    const text = draft.trim();
    if (!text || submitting || !workspaceName) return;
    const title = text.split(/\r?\n/, 1)[0]?.slice(0, 60) || "新会话";
    const res = activeGoal
      ? await props.onSendMessage(text)
      : await props.onCreateGoal({
          title,
          prompt: text,
          preset_id: currentPreset?.preset_id ?? presetId,
          model_name: currentPreset?.model_name ?? null,
          reasoning_effort: effort,
          permission_mode: permMode,
          isolation_mode: "worktree",
          reference_dirs: refDirs,
        });
    if (res !== null && res !== false) setDraft("");
  };

  return (
    <div data-chat-composer="true">
      <div className="rounded-2xl border border-[var(--border-hairline)] bg-[var(--bg-card)] px-3.5 py-2.5 shadow-sm">
        <textarea
          rows={2}
          aria-label="输入目标或续聊消息"
          placeholder={resolveComposerPlaceholder(workspaceName, Boolean(activeGoal))}
          value={draft}
          disabled={!workspaceName || submitting}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void submit();
            }
          }}
          className="w-full resize-none bg-transparent text-sm text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none disabled:opacity-50"
        />

        <div className="mt-1.5 flex items-center justify-between gap-2">
          <div className="flex items-center gap-1">
            <ComposerPlusMenu
              skills={props.skills}
              referenceDirs={refDirs}
              disabled={!workspaceName}
              onInsertToken={(tok) => setDraft((prev) => `${prev}${tok}`)}
              onAddReferenceDir={(dir) =>
                setRefDirs((prev) => (prev.includes(dir) ? prev : [...prev, dir]))
              }
              onRemoveReferenceDir={(dir) => setRefDirs((prev) => prev.filter((d) => d !== dir))}
            />
            <PermissionModePopover
              mode={effectivePerm}
              isolationMode={effectiveIsolation}
              disabled={!workspaceName}
              onChange={(nextMode) => {
                setPermMode(nextMode);
                if (activeGoal) void props.onUpdatePermission(nextMode);
              }}
            />
          </div>

          <div className="flex items-center gap-1.5">
            <ComposerModelControls
              presets={presets}
              activeGoal={activeGoal}
              selectedPresetId={presetId}
              currentPreset={currentPreset}
              rootPresetId={rootProc?.preset_id}
              effort={effort}
              onSelectPreset={(nextId) => {
                setPresetId(nextId);
                const m = presets.find((p) => p.preset_id === nextId);
                if (m?.reasoning_effort) setEffort(m.reasoning_effort);
              }}
              onSelectEffort={(nextEffort) => {
                setEffort(nextEffort);
                if (activeGoal) void props.onUpdatePermission(effectivePerm, nextEffort);
              }}
            />
            <BudgetRing
              usage={props.rootUsage}
              tokenLimit={activeGoal?.usage_limits.tokens ?? null}
            />
            <button
              type="button"
              aria-label="直达 CLI 终端"
              title="切换至 CLI 终端视图 (Alt+2)"
              onClick={() =>
                props.onOpenCli(rootProc?.process_id ?? activeGoal?.root_process_id ?? undefined)
              }
              className="ui-transition flex h-7 w-7 items-center justify-center rounded-lg text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
            >
              <TerminalIcon className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              aria-label="发送消息"
              disabled={!draft.trim() || !workspaceName || submitting}
              onClick={() => void submit()}
              className="ui-transition flex h-7 w-7 items-center justify-center rounded-full bg-[var(--cta-primary-bg)] text-xs font-bold text-[var(--cta-primary-fg)] hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-35"
            >
              ↑
            </button>
          </div>
        </div>
      </div>

      <ComposerFooterStrip
        workspaceName={workspaceName}
        branch={props.branch}
        isolation={effectiveIsolation}
        refDirCount={activeGoal ? activeGoal.reference_dirs.length : refDirs.length}
        processes={props.processes}
        onOpenCli={props.onOpenCli}
      />
    </div>
  );
}
