import { useState } from "react";
import { isImeComposingKeyEvent } from "../hooks/useKeymap";
import type { SettingsEditor } from "../hooks/useSettingsDefaults";
import { usePolicySimulation } from "../hooks/useSettingsDetails";
import { type PermissionMode, PermissionModeSchema } from "../types/agentOs";
import { ReferenceDir } from "../types/settingsDefaults";
import { BorderlessSelect } from "./BorderlessSelect";
import { MODE_OPTIONS } from "./PermissionModePopover";

const rules = [
  ["永久阻断毁灭命令", "直接、包装和编码混淆的毁灭命令在全部权限档位下都被拒绝。", "BLOCKED"],
  [
    "路径沙箱与只读边界",
    "工作区句柄隔离，参考目录强制只读，Probe 和 Reviewer 不可写盘或提权。",
    "内核锁定",
  ],
  [
    "完全权限必须隔离",
    "仅限独立 Git Worktree。非 Git 仓库直接拒绝，禁止回退到主仓库。",
    "隔离校验",
  ],
  ["策略文件的权限范围", "只能控制记忆字节上限，不能放宽鉴权、命令规则或沙箱限制。", "配置锁定"],
] as const;

export function PolicyBaseline({ compact = false }: { readonly compact?: boolean }) {
  return rules.slice(0, compact ? 3 : 4).map(([title, text, tag]) => (
    <div key={title} className="setting-row">
      <div>
        {title}
        <p>{text}</p>
      </div>
      <span className="badge">{tag}</span>
    </div>
  ));
}

function ReferenceDirs({
  editor,
  workspaceId,
  workspace,
}: {
  readonly editor: SettingsEditor;
  readonly workspaceId: string;
  readonly workspace: string;
}) {
  const [value, setValue] = useState("");
  const [error, setError] = useState("");
  const dirs = editor.draft?.workspace_reference_dirs[workspaceId] ?? [];
  const update = (next: string[]) => {
    editor.edit({
      workspace_reference_dirs: { ...editor.draft?.workspace_reference_dirs, [workspaceId]: next },
    });
    setError("");
  };
  const add = () => {
    const path = value.trim();
    if (dirs.length >= 8) return setError("最多 8 个只读目录。");
    if (!ReferenceDir.safeParse(path).success)
      return setError("请输入有效的绝对路径，最多 4096 字节。");
    if (dirs.includes(path)) return setError("该目录已在列表中。");
    update([...dirs, path]);
    setValue("");
  };
  return (
    <fieldset disabled={!editor.draft || editor.busy}>
      <h2>
        默认只读参考目录{" "}
        <small>
          {workspace} · {dirs.length}/8
        </small>
      </h2>
      {dirs.map((dir) => (
        <div key={dir} className="setting-row">
          <code>{dir}</code>
          <button
            type="button"
            aria-label={`移除 ${dir}`}
            onClick={() => update(dirs.filter((item) => item !== dir))}
          >
            移除
          </button>
        </div>
      ))}
      <div className="setting-row">
        <input
          className="flex-1 font-mono"
          aria-label="新增工作区只读参考目录"
          placeholder="输入只读目录的绝对路径"
          value={value}
          onChange={(e) => {
            setValue(e.target.value);
            setError("");
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !isImeComposingKeyEvent(e)) add();
          }}
        />
        <button type="button" disabled={dirs.length >= 8 || !value.trim()} onClick={add}>
          + 添加只读目录
        </button>
      </div>
      {error && <p role="alert">{error}</p>}
      <p>
        {dirs.length === 8 && "已达 8 个目录上限。"}
        保存时由服务端规范化并去重，拒绝敏感目录、工作区自身及其祖先目录。每次创建 Goal
        都会重新校验。
      </p>
    </fieldset>
  );
}

const tones = {
  SAFE: "ok",
  NEEDS_CONTEXT: "info",
  BLOCKED: "danger",
  REQUIRES_APPROVAL: "warning",
};
function PolicySimulation({
  baseUrl,
  workspaceId,
  mode,
}: {
  readonly baseUrl: string;
  readonly workspaceId: string;
  readonly mode: PermissionMode;
}) {
  const sim = usePolicySimulation(baseUrl, workspaceId, mode);
  const { result } = sim;
  return (
    <>
      <h2>
        命令规则自检 <small>当前工作区 · 新 Goal Root</small>
      </h2>
      <p>仅模拟策略。不会执行命令、创建审批或写入审计，结果不构成执行授权。</p>
      <div className="setting-row">
        <input
          className="flex-1 font-mono"
          autoComplete="off"
          spellCheck={false}
          aria-label="输入待模拟判定命令"
          placeholder="例如 git status"
          value={sim.command}
          onChange={(e) => sim.changeCommand(e.target.value)}
        />
        <BorderlessSelect
          ariaLabel="模拟权限模式"
          value={sim.mode}
          menuAlign="right"
          options={MODE_OPTIONS.map((option) => ({ value: option.id, label: option.label }))}
          onChange={(next) => sim.changeMode(PermissionModeSchema.parse(next))}
          className="bg-[var(--bg-elevated)] px-2.5 py-1 text-xs text-[var(--text-primary)]"
        />
        <button
          type="button"
          className="primary"
          disabled={sim.pending || !sim.command.trim()}
          onClick={sim.simulate}
        >
          {sim.pending ? "判定中…" : "模拟判定"}
        </button>
      </div>
      {result && (
        <div role="status" className="flex items-center gap-2 py-2">
          <span className={`badge ${tones[result.risk_level]}`}>{result.risk_level}</span>
          {result.reason}
          {result.needs_context && " · 需运行时上下文"}
        </div>
      )}
      {sim.error && <p role="alert">{sim.error}</p>}
    </>
  );
}

export function SettingsSecurity({
  editor,
  workspace,
  baseUrl,
}: {
  readonly editor: SettingsEditor;
  readonly workspace: string;
  readonly baseUrl: string;
}) {
  const { workspaceId, draft } = editor;
  const mode = draft?.default_permission_mode;
  return (
    <>
      <h2>
        新建 Goal 默认权限 <small>仅用于新草稿</small>
      </h2>
      <div className="setting-row">
        <div>
          权限模式<p>{MODE_OPTIONS.find((item) => item.id === mode)?.desc}</p>
        </div>
        <div className="segments">
          {MODE_OPTIONS.map((item) => (
            <button
              type="button"
              key={item.id}
              disabled={editor.busy || !draft}
              aria-pressed={mode === item.id}
              onClick={() => editor.edit({ default_permission_mode: item.id })}
            >
              {item.label}
            </button>
          ))}
        </div>
      </div>
      {mode === "full_access" && (
        <p className="warning">
          完全权限不可静默跨仓提权。每次创建前须明确确认，并由服务端校验隔离 Git Worktree 资格。
        </p>
      )}
      <h2>不可豁免的安全规则</h2>
      <PolicyBaseline />
      {workspaceId ? (
        <>
          <ReferenceDirs editor={editor} workspaceId={workspaceId} workspace={workspace} />
          <PolicySimulation
            key={mode}
            workspaceId={workspaceId}
            mode={mode ?? "ask"}
            baseUrl={baseUrl}
          />
        </>
      ) : (
        <p>请先选择工作区，再配置只读目录或模拟命令。</p>
      )}
    </>
  );
}
