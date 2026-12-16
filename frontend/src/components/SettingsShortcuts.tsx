const groups = [
  [
    "全局导航",
    [
      ["打开命令面板", "Ctrl+K"],
      ["打开或关闭设置", "Ctrl+,"],
      ["收起或展开左侧栏（编辑区和终端除外）", "Ctrl+B"],
      ["收起或展开检视器", "Ctrl+] / Ctrl+J"],
      ["关闭最上层弹窗、退出输入或返回工作台", "Esc"],
      ["切换深浅外观", "Ctrl+Shift+L"],
    ],
  ],
  [
    "主舞台、审批与编辑",
    [
      ["对话", "Alt+1"],
      ["终端", "Alt+2"],
      ["分屏", "Alt+3"],
      ["返回工作台并聚焦待审批或提问", "Alt+A"],
      ["切换终端画布", "Ctrl+`"],
      ["关闭当前代码标签", "Ctrl+Shift+W"],
      ["切换面板最大化", "Ctrl+Shift+F"],
      ["重命名侧栏槽位", "F2"],
    ],
  ],
  [
    "终端按键",
    [
      ["复制选区，无选区时传递给终端", "Ctrl+C"],
      ["直接传递给终端", "Esc / Ctrl+D / Ctrl+Z / Ctrl+R"],
    ],
  ],
] as const;

export function SettingsShortcuts() {
  return groups.map(([label, rows]) => (
    <section key={label}>
      <h2>{label}</h2>
      {rows.map(([action, keys]) => (
        <div className="setting-row" key={keys}>
          {action}
          <kbd>{keys}</kbd>
        </div>
      ))}
    </section>
  ));
}
