# ORCA_UI_REFERENCE_DIGEST.md — Orca Desktop ADE UI 设计原语借鉴摘要

> **参考来源**：`stablyai/orca`（MIT License，`v1.4.214`，commit `300de08ab6e1bc01c875142dd05440d457d21274`）  
> **使用边界**：仅沉淀空间比例、组件原语与对比度工程规范供 Lockbay 前端实施参考；**本仓库零引入任何第三方社区代码或运行时耦合**，严格保持 Lockbay 独立个人项目身份、Warm Obsidian Dark / Warm Paper Light 视觉语言与原创 Lockbay 矢量图标（[lockbay_icon_dark.svg](./lockbay_icon_dark.svg) / [lockbay_icon_light.svg](./lockbay_icon_light.svg)）。

---

## 1. 空间壳层与精确尺寸规范

- **App-Rail Shell Frame + 单浮卡主舞台**（参照 `main.css:291-309`、`AppRailFrame.tsx:12-63`、`SidebarToolbar.tsx:33-38`）：
  - `36px` 顶栏、`40px` 极细左导航栏（App-Rail）、无边框工作区列表与 `24px` 底部状态栏共享连续 `--shell-frame` 壳底，**侧栏绝不套多余外框与底部空条**；
  - `40px` App-Rail 与无框侧栏间仅留一条内缩 `1px` 发丝线（`top-2.5 bottom-2.5`），且 **App-Rail 与侧栏均支持收缩至 `0px` 自动隐藏**（左边沿悬停滑出条 + `420ms cubic-bezier(0.32,0.72,0,1)` 过渡）；
  - 仅中央主工作舞台以 `8–10px` 圆角浮卡承载，窗格间保留 `6px` 呼吸槽，分屏拖拽热区单侧 `7px` + `200ms` 悬停防抖延迟。
- **对比度与分层表面**（参照 `main.css:204-239, 700-708`、`notice-surface-tokens.ts:22-128`）：
  - 暗色主边框维持 `rgb(255 255 255 / 0.07)` 透明发丝线 + 悬浮顶边 `1px` 内高光（`rgba(255,255,255,0.06)`）；
  - 未聚焦分屏组操作条自动降不透明度至 `60%`，浅色小号警告文字向主墨色混色 `70%` 以确保 AA `>= 4.5:1` 可读性。

---

## 2. Chat / CLI 双模式核心原语映射

| 交互模块 | Orca 参考源码位置 | Lockbay 吸收落点 |
| :--- | :--- | :--- |
| **Chat 覆盖终端零断连** | `terminal-pane/chat/NativeChatPaneCover.tsx:10-44`<br>`native-chat-appearance.css:64-71` | 复用 Lockbay `TerminalSplitGrid.tsx:125` 稳定挂载 key，纯对话态仅对终端宿主施加 `hidden + inert`，切 `对话 ↔ 终端 ↔ 分屏` 零重连。 |
| **居中阅读列与用户气泡** | `NativeChatTranscriptColumn.tsx:6-28`<br>`NativeChatUserBubble.tsx:4-21` | `max-w-[736px]`（`46rem`）居中阅读列；用户消息右对齐轻底圆角气泡，AI 回复左对齐文档流无重框。 |
| **无边框工具步骤与文件行** | `NativeChatToolRun.tsx:169-220`<br>`NativeChatFileCard.tsx:80-87` (`variant="row"`) | 彻底去掉对话流中的“大块盒子”：工具执行用无框单行摘要；文件变更用 `28px` 扁平无框折叠行，点击按需滑出右侧 Diff。 |
| **输入框上方精简审批 Dock** | `NativeChatDock.tsx:7-76`<br>`native-chat-approval-card-frame.ts:55` (`quiet`) | 命令审批统一停靠在 Composer 正上方，仅 `64px` 高中性轻卡（首行命令 + `详情 ▾`，次行 `22px` 紧凑操作按钮），不打断上方对话阅读。 |
| **盾牌 4 档权限切换器** | `NativeChatPermissionModePicker.tsx:61-65, 104-105`<br>`native-chat-permission-mode-labels.ts:20-41` | 输入框左下 `🛡️` 直接切换 `Ask / Accept Edits / Auto / Full Access` 四档权限（`Full Access` 以克制暖琥珀提示，内核永保 `BLOCKED` 硬阻断）。 |
| **极简无分隔线 Composer** | `NativeChatComposerPane.tsx:39-162`<br>`NativeChatComposerToolbar.tsx:18-122` | 按会话 `draftScopeKey` 防丢草稿、IME 安全拦截 Enter；左下 `+` 与 `🛡️`，右下真实官方 Agent Logo（复用 `Claude` / `OpenAI Codex` / `Gemini` 官方图标，绝不捏造）+ 用量进度环 + `>_` + 圆形 `↑` 发送键。 |
| **命令面板与右滑抽屉** | `ui/command.tsx:73-367`、`ui/sheet.tsx:53-71` | `660px rounded-xl` `Ctrl+K` 命令面板；右侧检视器与 `ManualReview` 只读抽屉默认隐藏，按需滑出（`Ctrl+]`）并一键 `收起 ×`。 |

---

## 3. 配套设计系统参考图

- 设计系统与原子组件规范总表：[v2_05_component_system.png](./v2_05_component_system.png)
- 定稿前端 Chat/CLI 双模式规范与 Agent OS 契约映射：[CHAT_DUALMODE_UI_SPEC.md](./CHAT_DUALMODE_UI_SPEC.md)
- 上级总架构与 Backend-First 三阶段计划：[AGENT_OS_ARCHITECTURE_PLAN.md](../AGENT_OS_ARCHITECTURE_PLAN.md)
