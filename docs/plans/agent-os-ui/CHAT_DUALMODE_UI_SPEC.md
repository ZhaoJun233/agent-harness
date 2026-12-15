# CHAT_DUALMODE_UI_SPEC.md — Lockbay 前端极简 Chat / CLI 双模式视觉与交互定稿规范

> **状态**：✅ 视觉与交互基线已定稿（归属 Backend-First 路线 **Phase 3**，前端严格作为薄客户端消费 [AGENT_OS_ARCHITECTURE_PLAN.md](../AGENT_OS_ARCHITECTURE_PLAN.md) 定义的冻结 HTTP/WS 契约）  
> **设计参考摘要**：[ORCA_UI_REFERENCE_DIGEST.md](./ORCA_UI_REFERENCE_DIGEST.md)  
> **原创品牌图标**：[lockbay_icon_dark.svg](./lockbay_icon_dark.svg) · [lockbay_icon_light.svg](./lockbay_icon_light.svg)（左上角仅显示 `22×22` 图标，零冗余 `"Lockbay"` 字标）
>
> **设置页与二级核心页面规范**：[SECONDARY_PAGES_UI_SPEC.md](./SECONDARY_PAGES_UI_SPEC.md) · [v2_08_settings_page_dark.png](./v2_08_settings_page_dark.png) · [v2_08_settings_page_light.png](./v2_08_settings_page_light.png) · [v2_09_secondary_pages_overview.png](./v2_09_secondary_pages_overview.png) · [secondary_pages_prototype.html](./secondary_pages_prototype.html)

---

## 1. 定稿视觉画板索引

| 视图 | 预览图文件 | 核心验证要点 |
| :--- | :--- | :--- |
| **浅色主画板（Warm Paper Light）** | [v2_06_chat_page_light.png](./v2_06_chat_page_light.png) | 无边框连续壳底侧栏、居中 `740px` 无厚框对话流、输入框上方 `任务/进程树` 条 + `64px` 精简审批条、左下 `+ / 🛡️` 与右下官方 Claude Logo + 当前生效模型名与推理强度（如 `Claude Opus 4.6` · `High ▾`）+ 用量环 + 圆形 `↑`、右侧检视器默认隐藏。 |
| **暗色主画板（Warm Obsidian Dark）** | [v2_06_chat_page_dualmode.png](./v2_06_chat_page_dualmode.png) | 同源暗色低饱和矿石色调、透明 `7%` 发丝线与 `1px` 顶边内高光。 |
| **四态交互与全收缩规范** | [v2_07_chat_states_dualmode.png](./v2_07_chat_states_dualmode.png) | **状态 A**：导航条+左栏+右栏全部收缩（100% 满宽专注态 + 左边沿悬停呼出条）；**状态 B**：Chat + CLI 并排分屏（稳定挂载 key 零断连）；**状态 C**：空会话居中新版 Lockbay 图标引导；**状态 D**：盾牌 4 档权限切换弹层（含 `完全权限`）+ 按需滑出右侧 Diff/日志/只读回看抽屉。 |
| **组件原语与 Token 总表** | [v2_05_component_system.png](./v2_05_component_system.png) | Dark/Light Token 阶梯、CVA 按钮/徽章/标签/命令面板/抽屉规范与 Focus-Ring 标尺。 |

---

## 2. 已锁定的 6 项核心视觉与交互原则

1. **AI 对话 / CLI 为绝对视觉主角**：中央浮卡默认占视口 **82%** 宽度，内部采用 `max-w-[736px]` 居中阅读列；顶条正中提供 **`对话 (Chat) | 终端 (CLI) | 分屏`** 三态切换胶囊。
2. **彻底自由显隐，零强制占屏**：
   - **右侧检视器（Diff / 运行日志 / 代码 / 只读回看）默认隐藏**，按需通过 `Ctrl+]` 或点击对话行滑出，一键 `收起 ×`；
   - **左侧无边框工作区栏**融入连续壳底（去掉多余外框、重复顶部仓库下拉与底部空条），`Ctrl+B` / `«` 一键收起；
   - **最左 `40px` App-Rail** 底部配 `«` 自动隐藏把手，三栏全收缩时进入 **100% 满宽专注态**。
3. **无厚重盒子对话流**：原生消费后端 `process_transcript_events` 结构化流——工具步骤为无边框单行浅灰摘要，文件变更为 `28px` 扁平无框折叠行，仅悬停显露微弱底色。
4. **输入框正上方统一停靠区**：
   - 紧凑 **`任务 / 进程树 N/M ›`** 胶囊条：展示当前 Goal 下 Root + 派生 `Worker / Probe / Reviewer` 实时状态，点击可展开并单进程微干预（暂停/继续/发纠偏消息/切入 PTY）；
   - **`64px` 极简命令审批条**：统一承接来自 Root 或任意派生子进程的待审批请求（首行命令 + `详情 ▾`，次行 `允许 ↵ / 本任务同类免审 / 拒绝` + `在 CLI 中查看 ↗`）。
5. **极简无分隔线底栏 Composer + 官方真实 Agent Logo**：
   - 左下仅留 **`+`**（附件/`@引用`/参考目录/验证命令菜单）与 **`🛡️`**（4 档权限切换：`每次询问 / 自动接受编辑 / 智能审批 / 完全权限`）；
   - 右下为内联无框模型与推理强度选择（**严格复用官方 Claude `#D97757` 星芒 / OpenAI Codex / Google Gemini 真实 Logo，绝不捏造；Logo 右侧不再显示 Agent 名称，而是依次展示当前生效的模型名称与推理强度档位，如 `Claude Opus 4.6` `High ▾` / `GPT-5.3-Codex` `XHigh ▾` / `Gemini 2.5 Pro` `Medium ▾`，分别直接消费后端 `Goal / Process / Preset` 的 `model_name` 与 `reasoning_effort` 字段，此处不含工作树隔离文案**）+ 圆形预算进度环 + `>_` 直达 CLI + 纯圆 `↑` 发送键；工作树隔离状态继续留在框外下方轻底条（`lockbayd · 主仓库/Worktree · 分支` 与 `↪ 进程/槽位 ▾`）。
6. **零断连保活 + 两处旧缺陷修复**：
   - 严格保持 `TerminalSplitGrid.tsx:125` 稳定挂载 key，纯 `对话` 模式下仅对终端宿主置 `hidden + inert`，切换模式与工作区零重连；
   - Phase 3 同步修复 `CloseConfirmModal.tsx:127` 未定义 CSS 变量与 `StartupGuard.tsx:88` 过时 Python 后端文案。

---

## 3. 与 Agent OS 冻结后端契约的 1:1 映射（低耦合薄前端）

前端严守 `components -> hooks -> services -> types` 单向四层依赖（每文件 ≤ 250 物理行、每函数 ≤ 5 参数、认知复杂度 ≤ 12、零 `any`、`knip` 零死代码），**仅通过冻结契约消费后端状态**：

| 前端视图 / 组件（≤ 220 行/文件） | 消费的冻结 Agent OS 契约 |
| :--- | :--- |
| `AppRail.tsx` + 无框 `WorkspaceSidebar.tsx` | `GET /api/workspaces` + `GET /api/workspaces/{ws_id}/goals`（按 `root.preset_id` 渲染真实官方 Logo） |
| `ChatTimeline.tsx` + `ChatTurnItem.tsx` | `WS /ws/transcript/{ws_id}/{goal_id}?after_seq=`（原生渲染 `text / thinking / tool_call / tool_result / diff / status` 与 `ReviewVerdict`） |
| `ProcessTreePill.tsx`（输入框上方） | `GET /api/workspaces/{ws_id}/goals/{goal_id}/processes` + `POST .../processes/{proc_id}/{pause\|resume\|message\|cancel}` |
| `ApprovalDockBar.tsx`（输入框上方 `64px`） | `WS /ws/events` (`approval_required` / `process_ask_required`) + `POST /api/workspaces/{ws_id}/approvals/{id}` / `.../asks/{id}/reply` |
| `ChatComposer.tsx` + `PermissionModePopover.tsx` | `POST /api/workspaces/{ws_id}/goals`、`POST .../goals/{goal_id}/message`、`PATCH .../goals/{goal_id}/permission`、`GET .../skills`（右下角依据 `Goal / Process / Preset` 的 `model_name` 与 `reasoning_effort` 渲染「官方 Agent Logo + 当前模型名称 + 推理强度」，工作树隔离信息仅留框外底条） |
| `TerminalSplitGrid.tsx`（终端 / 分屏态） | `WS /ws/terminal/{ws_id}/{focused_proc_id}`（直接复用于任意 Root / Worker / Probe / Reviewer 进程） |
| `RightInspectorPanel.tsx` + `ManualReviewSheet.tsx` | `GET /worktrees/{wt_id}/diff` + `GET /processes/{proc_id}/log` + `GET /processes/{proc_id}/review`（默认隐藏，`Ctrl+]` 按需滑出） |
| `CommandPalette.tsx` + `useGlobalShortcuts.ts` | 统一绑定 `Ctrl+K` / `Ctrl+B` / `Ctrl+]` / `Alt+A` / `Alt+1..3`（并在 `terminalFit.ts` 放行全局组合键） |
