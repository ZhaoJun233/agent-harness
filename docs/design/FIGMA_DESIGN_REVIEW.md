# Agent Harness 前端重构视觉设计稿（Figma v2 · ElevenLabs UI × Orca IDE）

- **交互式高保真设计原型（`/frontend-design` 补充定稿 · 浏览器直接可体验）**：[workbench-v2-interactive.html](./prototype/workbench-v2-interactive.html)
- **Figma 在线设计文件（已有 Dark 基准）**：[Agent Harness — Frontend Refactor UI (v2)](https://www.figma.com/design/nSaVd5docRSQyuTNVefRz7)
  - `Page 1` · 设计变量与组件库（`StatusDot`、`Button`）：https://www.figma.com/design/nSaVd5docRSQyuTNVefRz7?node-id=0-1
  - `01 · 主工作台宽屏运行态 (1440×900)`：https://www.figma.com/design/nSaVd5docRSQyuTNVefRz7?node-id=12-46
  - `02 · 最小窗口槽位标签页模式 (1024×680)`：https://www.figma.com/design/nSaVd5docRSQyuTNVefRz7?node-id=12-240
  - `03 · Diff 审查抽屉升级态 (1440×900)`：https://www.figma.com/design/nSaVd5docRSQyuTNVefRz7?node-id=13-46
  - `04 · StartupGuard 离线降级页 (1440×900)`：https://www.figma.com/design/nSaVd5docRSQyuTNVefRz7?node-id=13-169
- **关联重构计划**：[FRONTEND_REFACTOR_PLAN.md](../plans/FRONTEND_REFACTOR_PLAN.md)
- **早期信息架构 SVG 线框存档**：
  - [01-desktop-workbench-1440x900.svg](./wireframes/01-desktop-workbench-1440x900.svg)
  - [02-narrow-1024x680-tabs-mode.svg](./wireframes/02-narrow-1024x680-tabs-mode.svg)
  - [03-diff-drawer-1440x900.svg](./wireframes/03-diff-drawer-1440x900.svg)
  - [04-startup-guard-offline-1440x900.svg](./wireframes/04-startup-guard-offline-1440x900.svg)

---

## 1. Dark × Light 双主题设计系统摘要（1:1 映射 `frontend/src/index.css`）

### 1.1 语义 CSS Token 双主题对照表

| 语义变量 | Dark（暖炭黑 · ElevenLabs Dark） | Light（暖纸白 · ElevenLabs Light） | 核心用途 |
| :--- | :--- | :--- | :--- |
| `--bg-canvas` | `#0C0A09` | `#FAFAF9` | 应用主底布 |
| `--bg-sidebar` | `#110F0E` | `#F5F5F4` | 左侧 `WorkspaceSidebar` 与右侧文件树底色 |
| `--bg-chrome` | `#131110` | `#FFFFFF` | 顶栏、窗格头栏、右侧面板顶栏 |
| `--bg-card` | `#171513` | `#FFFFFF` | 任务卡片、面板分组、弹窗表面 |
| `--bg-elevated` | `#201D1A` | `#F5F5F4` | 悬停项、Popover、右键菜单、Chip |
| `--bg-terminal` | `#090807` | `#FCFBF9` | `xterm.js` 真终端画布背景（可被强制深色开关覆盖） |
| `--border-hairline` | `#24211E` | `#E7E5E4` | 1px 发丝线栏间/行间分隔 |
| `--border-subtle` | `#332E2A` | `#D6D3D1` | 次级按钮框、输入框边框与卡片聚焦轮廓 |
| `--text-primary` | `#FAFAF9` | `#1C1917` | 主标题、正文字段与高对比主按钮前景色 |
| `--text-secondary` | `#A8A29E` | `#57534E` | 次要正文、分支名与目录路径 |
| `--text-muted` | `#78716C` | `#78716C` | 时间戳、行号与不可用辅助文本 |
| `--cta-primary-bg / fg` | `#FAFAF9` / `#0C0A09` | `#1C1917` / `#FAFAF9` | 高对比胶囊主操作按钮 |
| `--state-running` | `#38BDF8` | `#0284C7` | 运行中脉冲点、活跃聚焦指示线 |
| `--state-completed` | `#34D399` | `#059669` | 已完成状态与 `A` 新增角标 |
| `--state-warning` | `#F59E0B` | `#D97706` | 非致命 stderr 告警折叠条与待审批高亮 |
| `--state-danger` / `cta-danger-bg` | `#FCA5A5` / `#2E1414` | `#DC2626` / `#FEF2F2` | 危险强杀 / 清理隔离区操作与校验阻断 |
| `--diff-add-bg` / `--diff-del-bg` | `rgba(52,211,153,0.12)` / `rgba(239,68,68,0.12)` | `rgba(5,150,105,0.10)` / `rgba(220,38,38,0.10)` | 结构化 Diff 增删行底色 |

### 1.2 `xterm.js` 联动主题与字体栈
- **主题模式**：支持 `dark` / `light` / `system`（跟随 `prefers-color-scheme`）三态无闪烁切换，另提供 `terminalForceDark` 布尔偏好（默认关闭：终端随主题联动；开启：浅色 UI 下仍保持 `#090807` 深色终端）。
- **浅色终端参考色板 (`WARM_LIGHT_XTERM_THEME`)**：`background: "#FCFBF9"`、`foreground: "#1C1917"`、`cursor: "#1C1917"`、`selectionBackground: "rgba(2,132,199,0.18)"`、`red: "#DC2626"`、`green: "#059669"`、`yellow: "#D97706"`、`blue: "#0284C7"`、`brightBlack: "#78716C"`。
- **字体栈**：`Noto Sans SC`（中文/混排）+ `Geist`（品牌/标题）+ `JetBrains Mono`（终端、Commit、Diff、ID）。

---

## 2. 已有高保真 Figma 渲染预览（已通过独立视觉质检 `4/4 PASS`）

### 1. 主工作台宽屏运行态（`1440×900`）
![01 · 主工作台宽屏运行态](./figma-renders/01-desktop-workbench-1440x900.png)

### 2. 最小窗口槽位标签页保活模式（`1024×680`）
![02 · 最小窗口槽位标签页模式](./figma-renders/02-narrow-1024x680-tabs-mode.png)

### 3. Diff 审查抽屉升级态（`1440×900`）
![03 · Diff 审查抽屉升级态](./figma-renders/03-diff-drawer-1440x900.png)

### 4. StartupGuard 离线降级页（`1440×900`）
![04 · StartupGuard 离线降级页](./figma-renders/04-startup-guard-offline-1440x900.png)

---

## 3. 新增增量状态高保真预览（`/frontend-design` 交互原型无头实拍 · 已通过独立视觉质检 `3/3 PASS`）

> 因 Figma Starter 账号触发 MCP 调用上限，工作区与 Agent 树自由展开、Agent 原地重命名/右键菜单、Dark/Light/System 三态主题与 `xterm.js` 联动、右侧文件树/代码/Markdown/脱敏预览及路径插入终端等新增功能已通过 **`/frontend-design`** 单文件交互原型 [workbench-v2-interactive.html](./prototype/workbench-v2-interactive.html) 完成生产级设计实现与 Playwright E2E 实拍校验（`console_errors = []`、`page_errors = []`、`3/3 PASS`）。

### 5. 工作区-Agent 树展开 + 右侧只读代码预览（Dark 暖炭黑 · `1440×900`）
![05 · 工作区-Agent 树展开与右侧文件预览 (Dark)](./prototype-renders/05-workspace-tree-file-preview-dark-1440x900.png)

### 6. 浅色暖纸白主题 + 终端自适应 + Markdown 安全渲染预览（Light · `1440×900`）
![06 · 浅色主题主工作台与 Markdown 预览 (Light)](./prototype-renders/06-light-theme-workbench-1440x900.png)

### 7. Agent 右键菜单 + `.env.local` 敏感脱敏拦截 + 路径插入聚焦终端（Dark · `1440×900`）
![07 · Agent 右键菜单与敏感文件脱敏拦截 (Dark)](./prototype-renders/07-rename-context-and-env-guard-1440x900.png)
