import type { LayoutPreferencesHandle } from "../hooks/useLayoutPreferences";
import type { ThemePreferenceState } from "../hooks/useThemePreference";
import { clampTerminalFontSize } from "../hooks/useWorkbenchLayout";

const modes = [
  ["dark", "暗色"],
  ["light", "浅色"],
  ["system", "跟随系统"],
] as const;
const stages = { chat: "对话", cli: "终端", split: "分屏" };

export function SettingsGeneral({
  theme,
  layout,
}: {
  readonly theme: ThemePreferenceState;
  readonly layout: LayoutPreferencesHandle;
}) {
  const { terminalFontSize: size, stageMode, rightPanelOpen, sidebarOpen } = layout.prefs;
  const step = (delta: number) =>
    layout.patchPrefs((prev) => ({
      ...prev,
      terminalFontSize: clampTerminalFontSize(prev.terminalFontSize + delta),
    }));
  return (
    <>
      <h2>外观与终端</h2>
      <div className="setting-row">
        <div>
          界面外观<p>Warm Obsidian 暗色与 Warm Paper 浅色，跟随系统时自动切换。</p>
        </div>
        <div className="segments">
          {modes.map(([value, name]) => (
            <button
              type="button"
              key={value}
              aria-pressed={theme.themeMode === value}
              onClick={() => theme.setThemeMode(value)}
            >
              {name}
            </button>
          ))}
        </div>
      </div>
      <div className="setting-row">
        <div>
          终端保持深色底<p>浅色界面下仍然使用深色终端背景。</p>
        </div>
        <button
          type="button"
          role="switch"
          aria-label="终端保持深色底"
          aria-checked={theme.terminalForceDark}
          onClick={() => theme.setTerminalForceDark(!theme.terminalForceDark)}
        />
      </div>
      <div className="setting-row">
        <div>
          等宽字体与终端字号（11–16px）
          <p
            style={{
              fontFamily: '"JetBrains Mono", "Cascadia Code", Consolas, monospace',
              fontSize: size,
            }}
          >
            JetBrains Mono, Cascadia Code, Consolas
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            aria-label="减小终端字号"
            disabled={size <= 11}
            onClick={() => step(-1)}
          >
            −
          </button>
          <output aria-label="终端字号">{size}px</output>
          <button
            type="button"
            aria-label="增大终端字号"
            disabled={size >= 16}
            onClick={() => step(1)}
          >
            +
          </button>
        </div>
      </div>
      <h2>工作台布局偏好</h2>
      <div className="setting-row">
        <div>
          当前舞台<p>工作台会记住最近使用的视图和面板布局。</p>
        </div>
        {stages[stageMode]}
      </div>
      <div className="setting-row">
        <div>
          持久布局<p>返回工作台后可通过快捷键调整。</p>
        </div>
        侧栏{sidebarOpen ? "展开" : "收起"} · 检视器{rightPanelOpen ? "展开" : "收起"}
      </div>
      <div className="setting-row">
        <div>
          关闭窗口保护<p>有运行中终端、未保存文件或任一工作区的活跃 Goal、进程时要求确认。</p>
        </div>
        <span className="badge ok">强制启用</span>
      </div>
    </>
  );
}
