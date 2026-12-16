import { parseGoalLimits } from "../hooks/goalLimits";
import { type GoalDraftStore, useGoalDraft } from "../hooks/useGoalDraft";
import { isImeComposingKeyEvent } from "../hooks/useKeymap";
import type {
  AgentOsGoal,
  AgentOsPreset,
  AgentOsProcess,
  PermissionMode,
  SkillSummary,
} from "../types/agentOs";
import type { CreateGoalPayload, ProcessUsage } from "../types/agentOsPayloads";
import type { SettingsDefaults } from "../types/settingsDefaults";
import { BudgetRing, ComposerModelControls } from "./ComposerModelControls";
import { ComposerPlusMenu } from "./ComposerPlusMenu";
import { GoalLimitControls } from "./GoalLimitControls";
import { TerminalIcon } from "./Icons";
import { PermissionModePopover } from "./PermissionModePopover";

export interface ChatComposerProps {
  readonly workspaceId?: string | null;
  readonly draftStore?: GoalDraftStore;
  readonly defaults?: SettingsDefaults | null;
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
  const { activeGoal, workspaceName, submitting } = props;
  const editor = useGoalDraft({
    ...props,
    goalId: activeGoal?.goal_id,
    defaults: activeGoal ? null : props.defaults,
  });
  const limits = parseGoalLimits(editor.limits);
  const { draft, presets, presetId, currentPreset, effort, permMode, refDirs } = editor;
  const rootProc = props.processes.find((p) => p.kind === "root");
  const effectivePerm = activeGoal?.permission_mode ?? permMode;
  const effectiveIsolation = activeGoal?.isolation_mode ?? "worktree";

  const create = (text: string) =>
    props.onCreateGoal({
      title: text.split(/\r?\n/, 1)[0]?.slice(0, 60) || "新会话",
      prompt: text,
      preset_id: presetId,
      model_name: currentPreset?.model_name ?? null,
      reasoning_effort: effort,
      permission_mode: permMode,
      isolation_mode: "worktree",
      reference_dirs: refDirs,
      ...(limits.value && { usage_limits: limits.value }),
    });
  const submit = async (): Promise<void> => {
    const text = draft.trim();
    if (!text || submitting || !workspaceName) return;
    if (!activeGoal && (limits.error || !editor.confirmPermission(workspaceName))) return;
    const res = await (activeGoal ? props.onSendMessage(text) : create(text));
    if (res !== null && res !== false) editor.reset();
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
          onChange={(e) => editor.setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !isImeComposingKeyEvent(e)) {
              e.preventDefault();
              void submit();
            }
          }}
          className="w-full resize-none bg-transparent text-sm text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none disabled:opacity-50"
        />

        {!activeGoal && (
          <GoalLimitControls
            fields={editor.limits}
            onChange={editor.setLimits}
            error={limits.error}
            disabled={!workspaceName || submitting}
          />
        )}
        <div className="mt-1.5 flex items-center justify-between gap-2">
          <div className="flex items-center gap-1">
            <ComposerPlusMenu
              skills={props.skills}
              referenceDirs={refDirs}
              disabled={!workspaceName}
              onInsertToken={(tok) => editor.setText(draft + tok)}
              onAddReferenceDir={(dir) => {
                if (!refDirs.includes(dir)) editor.setDirs([...refDirs, dir]);
              }}
              onRemoveReferenceDir={(dir) => editor.setDirs(refDirs.filter((d) => d !== dir))}
            />
            <PermissionModePopover
              mode={effectivePerm}
              isolationMode={effectiveIsolation}
              disabled={!workspaceName}
              onChange={(nextMode) => {
                if (activeGoal) void props.onUpdatePermission(nextMode);
                else editor.setPermission(nextMode);
              }}
            />
          </div>

          <div className="flex items-center gap-1.5">
            <ComposerModelControls
              presets={presets}
              activeGoal={activeGoal}
              selectedPresetId={presetId}
              currentPreset={currentPreset}
              rootPresetId={activeGoal ? rootProc?.preset_id : undefined}
              effort={effort}
              onSelectPreset={editor.setPreset}
              onSelectEffort={(nextEffort) => {
                if (activeGoal) void props.onUpdatePermission(effectivePerm, nextEffort);
                else editor.setEffort(nextEffort);
              }}
            />
            <BudgetRing
              usage={props.rootUsage}
              tokenLimit={
                activeGoal ? activeGoal.usage_limits.tokens : (limits.value?.tokens ?? null)
              }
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
              disabled={!draft.trim() || !workspaceName || submitting || Boolean(limits.error)}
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
