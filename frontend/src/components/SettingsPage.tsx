import { useState } from "react";
import type { SettingsEditor } from "../hooks/useSettingsDefaults";
import type { SecondaryShellProps } from "./SecondaryShell";
import { PageHeading } from "./SecondaryStage";
import { SettingsAgents } from "./SettingsAgents";
import { SettingsDiagnostics } from "./SettingsDiagnostics";
import { SettingsGeneral } from "./SettingsGeneral";
import { SettingsSecurity } from "./SettingsSecurity";
import { SettingsShortcuts } from "./SettingsShortcuts";

const sections = [
  [
    "general",
    "通用与外观",
    "主题和终端排版会立即应用到当前窗口。",
    "M5 3v8m0 5v5M12 3v3m0 5v10M19 3v11m0 5v2M2 13h6m1-5h6m1 8h6",
  ],
  [
    "agents",
    "Agent 预设与默认模型",
    "保存后仅预填新 Goal，保留编辑中的草稿和已运行的进程。",
    "M5 5h14v14H5zM9 9h6v6H9zM9 2v3m6-3v3M9 19v3m6-3v3M2 9h3m-3 6h3m14-6h3m-3 6h3",
  ],
  [
    "security",
    "安全策略与权限基线",
    "配置新 Goal 的权限和只读目录，或在当前工作区试算命令风险。",
    "M12 2 3 6v6c0 5 9 10 9 10s9-5 9-10V6Z",
  ],
  [
    "shortcuts",
    "快捷键",
    "输入法组字和安全确认期间暂停全局导航。",
    "M2 5h20v14H2zM6 9h.1m4 0h.1m4 0h.1m4 0h.1M8 14h8",
  ],
  ["daemon", "守护进程与诊断", "本机实例状态与脱敏路径均为只读信息。", "M2 12h5l3-9 5 18 3-9h4"],
] as const;

type Section = (typeof sections)[number];

function SaveControls({ editor }: { readonly editor: SettingsEditor }) {
  const { status, dirty, error } = editor;
  const busy = editor.busy || status === "saving";
  return (
    <div className="settings-actions">
      <span role="status">
        {status === "saved" && "已保存"}
        {status === "loading" && "正在加载…"}
        {status === "saving" && "正在保存…"}
        {dirty && !busy && "有未保存的更改"}
      </span>
      {error && <span role="alert">{error}</span>}
      {dirty && (
        <button type="button" disabled={busy} onClick={editor.discard}>
          放弃改动
        </button>
      )}
      {error && (
        <button type="button" disabled={busy} onClick={editor.reload}>
          重新加载
        </button>
      )}
      <button
        type="button"
        className="primary"
        onClick={editor.save}
        disabled={busy || !dirty || status === "conflict"}
      >
        保存默认值
      </button>
    </div>
  );
}

export function SettingsPage({
  ctrl,
  state,
  theme,
  layout,
  workspace,
}: SecondaryShellProps & { readonly workspace: string }) {
  const [section, setSection] = useState<Section>(sections[1]);
  const [id, title, description] = section;
  const { settings } = ctrl;
  return (
    <>
      <nav aria-label="设置分组" className="settings-nav">
        <h2 className="px-2.5 pb-2 text-sm font-semibold">设置</h2>
        {sections.map((entry) => (
          <button
            type="button"
            key={entry[0]}
            aria-label={entry[1]}
            aria-current={entry === section ? "page" : undefined}
            onClick={() => setSection(entry)}
          >
            <svg
              viewBox="0 0 24 24"
              width="15"
              height="15"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.75"
              strokeLinecap="round"
              aria-hidden="true"
            >
              <path d={entry[3]} />
            </svg>
            <span>{entry[1]}</span>
          </button>
        ))}
        <p className="mt-auto border-t border-[var(--border-hairline)] px-2 pt-3 text-xs">
          {settings.dirty ? "默认值尚未保存" : "本机偏好"}
        </p>
      </nav>
      <main className="settings-stage" key={id}>
        <div className="mx-auto max-w-[740px]">
          <div className="settings-head">
            <div>
              <PageHeading title={title} />
              <p>{description}</p>
            </div>
            {(id === "agents" || id === "security") && <SaveControls editor={settings} />}
          </div>
          {id === "general" && <SettingsGeneral theme={theme} layout={layout} />}
          {id === "agents" && (
            <SettingsAgents
              editor={settings}
              baseUrl={state.apiBaseUrl}
              presets={ctrl.goalSession.agentOsPresets}
              onSecurity={() => setSection(sections[2])}
            />
          )}
          {id === "security" && (
            <SettingsSecurity
              key={state.activeWorkspaceId}
              editor={settings}
              workspace={workspace}
              baseUrl={state.apiBaseUrl}
            />
          )}
          {id === "shortcuts" && <SettingsShortcuts />}
          {id === "daemon" && (
            <SettingsDiagnostics
              key={state.activeWorkspaceId}
              diagnostics={state.diagnostics}
              baseUrl={state.apiBaseUrl}
            />
          )}
        </div>
      </main>
    </>
  );
}
