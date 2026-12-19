import type { SettingsEditor } from "../hooks/useSettingsDefaults";
import { useSettingsDetails } from "../hooks/useSettingsDetails";
import type { AgentOsPreset } from "../types/agentOs";
import { OfficialPreset, ReasoningEffort } from "../types/settingsDefaults";
import { AgentBrandIcon } from "./AgentBrandIcon";
import { BorderlessSelect } from "./BorderlessSelect";
import { PolicyBaseline } from "./SettingsSecurity";

const labels = { claude: "Claude", codex: "Codex", gemini: "Gemini" };
type PresetId = keyof typeof labels;

function AgentRow({
  editor,
  preset,
  id,
}: {
  readonly editor: SettingsEditor;
  readonly preset: AgentOsPreset;
  readonly id: PresetId;
}) {
  const { draft } = editor;
  if (!draft) return null;
  const current = draft.preset_defaults[id] ?? { model_name: null, reasoning_effort: null };
  const update = (change: Partial<typeof current>) =>
    editor.edit({ preset_defaults: { ...draft.preset_defaults, [id]: { ...current, ...change } } });
  return (
    <div className="setting-row">
      <div>
        <div className="flex flex-wrap items-center gap-1.5">
          <AgentBrandIcon presetId={id} size={16} />
          {preset.label}
          <span className={preset.available ? "badge ok" : "badge"}>
            {preset.available ? "已检测" : "未检测到"}
          </span>
          {draft.selected_preset_id === id && <span className="badge info">默认预设</span>}
        </div>
        <p>
          出厂默认 {preset.model_name ?? "未指定"} · {preset.reasoning_effort ?? "未指定"}
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <input
          aria-label={`${preset.label} 默认模型名`}
          className="w-48 font-mono"
          value={current.model_name ?? ""}
          placeholder={preset.model_name ?? "使用预设默认"}
          onChange={(e) => update({ model_name: e.target.value || null })}
        />
        <BorderlessSelect
          ariaLabel={`${preset.label} 默认推理强度`}
          value={current.reasoning_effort ?? ""}
          menuAlign="right"
          options={[
            { value: "", label: `默认 (${preset.reasoning_effort ?? "—"})` },
            ...preset.supported_reasoning_efforts
              .filter((value) => ReasoningEffort.safeParse(value).success)
              .map((value) => ({ value, label: value })),
          ]}
          onChange={(next) =>
            update({
              reasoning_effort: next ? ReasoningEffort.parse(next) : null,
            })
          }
          className="bg-[var(--bg-elevated)] px-2.5 py-1 text-xs text-[var(--text-primary)]"
        />
      </div>
    </div>
  );
}

export function SettingsAgents({
  editor,
  baseUrl,
  presets,
  onSecurity,
}: {
  readonly editor: SettingsEditor;
  readonly baseUrl: string;
  readonly presets: readonly AgentOsPreset[];
  readonly onSecurity: () => void;
}) {
  const profiles = useSettingsDetails(baseUrl, "profiles");
  return (
    <>
      <h2>
        新建 Goal 默认预设与模型参数 <small>模型名留空时使用出厂默认</small>
      </h2>
      <fieldset disabled={editor.busy || !editor.draft}>
        <div className="setting-row">
          <div>
            默认选中预设<p>手动选择优先。自动模式使用首个可用预设。</p>
          </div>
          <div className="segments">
            <button
              type="button"
              aria-pressed={editor.draft?.selected_preset_id === null}
              onClick={() => editor.edit({ selected_preset_id: null })}
            >
              自动
            </button>
            {OfficialPreset.options.map((id) => (
              <button
                type="button"
                key={id}
                aria-pressed={id === editor.draft?.selected_preset_id}
                onClick={() => editor.edit({ selected_preset_id: id })}
              >
                {labels[id]}
              </button>
            ))}
          </div>
        </div>
        {OfficialPreset.options.map((id) => {
          const preset = presets.find((p) => p.preset_id === id);
          return preset ? (
            <AgentRow key={id} id={id} editor={editor} preset={preset} />
          ) : (
            <p key={id}>{labels[id]} 预设信息暂不可用</p>
          );
        })}
      </fieldset>
      <h2>
        自定义档案与环境边界 <small>档案仅映射预设</small>
      </h2>
      {profiles.data?.map((profile) => (
        <div key={profile.id} className="setting-row">
          <span className="inline-flex items-center gap-2">
            <AgentBrandIcon presetId={profile.preset_id} size={14} />
            {profile.id} <span className="badge">profile → {profile.preset_id}</span>
          </span>
          <span className="badge">{profile.available ? "可用" : "不可用"}</span>
        </div>
      ))}
      {profiles.data?.length === 0 && <p>暂无自定义档案</p>}
      {!profiles.data && <p>{profiles.error ?? "正在读取档案…"}</p>}
      <div className="setting-row">
        <div>
          子进程环境变量隔离
          <p>
            只继承白名单内的系统和工具变量，隔离提供方密钥、代理、SSH Agent
            和控制令牌。内核按需注入专用进程凭据。
          </p>
        </div>
        <span className="badge info">白名单继承</span>
      </div>
      <h2>
        不可豁免的安全规则{" "}
        <button type="button" onClick={onSecurity}>
          完整策略与自检 →
        </button>
      </h2>
      <PolicyBaseline compact />
    </>
  );
}
