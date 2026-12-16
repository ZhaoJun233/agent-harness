# SECONDARY_PAGES_UI_SPEC.md — Lockbay 设置页与二级核心页面视觉、交互及契约规范

- **文档状态**：定稿设计规范（已吸收 Astra 独立审核全部 2 P0 / 8 P1 / 2 P2 意见）。**当前已落地：Phase 4 设置页与 B1–B5 二级核心页（Skills & MCP / 用量与预算 / Worktrees & 安全审计）、默认值设置与诊断接口均已交付并验证（HEAD `cd42b1c6`）；文中 `[拟增后端契约]` 已按实际路由实现，现状见根 [README.md](../../../README.md)**
- **状态口径分层**：正文与 §5 严格区分 **`[已核实现状]`**（基于基线 `502c0af` 源码实测）、**`[拟增后端契约]`**（Phase 4 Backend-First 增量，尚未实现/冻结）与 **`[仅设计示意]`**（交互原型与视觉稿演示，不代表运行态落盘或零断连证据）
- **上游总纲与主舞台规范**：[AGENT_OS_ARCHITECTURE_PLAN.md](../AGENT_OS_ARCHITECTURE_PLAN.md) · [CHAT_DUALMODE_UI_SPEC.md](./CHAT_DUALMODE_UI_SPEC.md) · [ORCA_UI_REFERENCE_DIGEST.md](./ORCA_UI_REFERENCE_DIGEST.md)
- **原创品牌图标**：[lockbay_icon_dark.svg](./lockbay_icon_dark.svg) · [lockbay_icon_light.svg](./lockbay_icon_light.svg)（仅左上角 `22×22` 单图标，零冗余字标）
- **高保真预览与交互原型**：[v2_08_settings_page_dark.png](./v2_08_settings_page_dark.png) · [v2_08_settings_page_light.png](./v2_08_settings_page_light.png) · [v2_09_secondary_pages_overview.png](./v2_09_secondary_pages_overview.png) · [secondary_pages_prototype.html](./secondary_pages_prototype.html)

---

## 1. 视觉锚点、对比度与可访问性硬约束

所有二级核心页面与设置页严格延续 Lockbay 既有视觉系统，不引入厚重卡片墙或新皮肤：

| 视觉维度 | 暗色（Warm Obsidian Dark） | 浅色（Warm Paper Light） | 工程与可访问性约束 |
| :--- | :--- | :--- | :--- |
| 连续壳底（`36px` 顶栏 / `40px` App-Rail / 左侧无框导航） | `#11100F` / `#141210` | `#F3F2EF` / `#F6F5F2` | 顶栏与 [ORCA_UI_REFERENCE_DIGEST.md](./ORCA_UI_REFERENCE_DIGEST.md) 统一为 `36px`；无外框套盒，仅以 `1px` 发丝线内缩分隔 |
| 单浮卡主舞台背景 | `#0C0A09`（内部操作面 `#181614`） | `#FAF9F7`（内部操作面 `#FFFFFF`） | `8–10px` 圆角单浮卡；禁止嵌套卡片与同尺寸指标卡片墙 |
| 发丝线与柔和描边 | `rgba(255,255,255,0.08)` / `#38332E` | `#E4E1DC` / `#CFC9C0` | 层级靠留白、字重与发丝线建立，不使用渐变字与装饰阴影 |
| 正文与次级墨色 | `#FAFAF9` / `#B5AFA9` / `#9A938C` | `#1C1917` / `#4A4540` / `#57524C` | 正文、次级说明与表格小字实测对比度均 **≥ 4.5:1 (WCAG AA)**；数字列统一 `tabular-nums` |
| 语义文字色与装饰色分离 | 绿 `#34D399` · 蓝 `#38BDF8` · 琥珀 `#FBBF24` · 红 `#FCA5A5` · 紫 `#A5B4FC` | **文字专用**：绿 `#047857` · 蓝 `#0369A1` · 琥珀 `#92400E` · 红 `#B91C1C` · 紫 `#4338CA`（装饰圆点/边框另用中饱和色） | 浅色徽章、链接、悬停与选中态须通过离线 Chromium 计算透明底合成后均 **≥ 4.5:1** |
| 官方 Agent 品牌原语 | Claude `#D97757` 星芒 / OpenAI Codex 绳结 / Google Gemini 四角星 | 同左（浅色 Codex 用 `#1C1917`） | 严格复用 `AgentBrandIcon.tsx`，绝不捏造图标 |

### 键盘与无障碍交互规范
- 表格与时间线内所有可交互触发器必须使用原生 `<button type="button">`（禁止仅靠 `<tr onclick>` 或 `<div onclick>` 触发）；
- 所有输入与选择控件均具备显式 `aria-label` 或关联 `<label>`，展开/选中/开关分别维护 `aria-expanded`、`aria-pressed` / `aria-current`、`role="switch"` + `aria-checked`；
- 交互更新时保持键盘焦点与光标位置不丢失（真实前端由 React 受控组件局部更新；静态原型 `[仅设计示意]` 的 `innerHTML` 刷新亦须显式恢复焦点）；
- 保存类操作仅在后端返回成功响应后显示 `已保存`，失败时呈现显式错误提示与回读恢复，绝不在内存中伪造落盘成功。

---

## 2. `40px` App-Rail 导航、热键体系与 PTY 零断连保活

### 2.1 导航轨位与无工作区降级策略

| 轨位分区 | 图标入口 | 目标页面 / 行为 | 入口快捷键 | 无工作区时表现 |
| :--- | :--- | :--- | :--- | :--- |
| **顶部 · 主工作台** | 对话 / 终端 / 分屏 | 返回主工作台对应视图（与顶栏三态胶囊同步） | `Alt+1` / `Alt+2` / `Alt+3` | 显示选择/打开工作区引导 |
| **中段 · 二级核心页**（发丝线隔开） | 能力中心（Skills & MCP） | 共享 Skills 渐进式披露 & 托管 MCP Hub | 命令面板 `Ctrl+K`（新增入口） | Builtin/User Skills 与全局 MCP 可看；项目层提示选择工作区 |
| | 用量与预算（Usage & Budgets） | Goal 多进程账本 & Task 独立网关账本 | 命令面板 `Ctrl+K`（新增入口） | 提示选择工作区以查看仓库账本 |
| | Worktree 与安全审计（Worktrees & Audit） | 隔离工作树只读台账 & 本机全局 7 天 `audit.db` | 命令面板 `Ctrl+K`（新增入口） | **保留全局 `audit.db` 审计**；上半区 Worktree 给选择工作区入口 |
| **底部 · 全局系统** | 深浅主题切换 / **设置（齿轮）** / `«` 收缩 | 切换外观 / 打开设置页 / 收缩导航轨 | `Ctrl+Shift+L` / **`Ctrl+,`** | **完整保留全部全局设置**（仅工作区级 `reference_dirs` 提示选工作区） |

> **命令面板整合**：`commandPaletteItems` 统一补齐「能力中心（Skills & MCP）」「用量与预算」「Worktree 与安全审计」「打开设置」入口。

### 2.2 统一热键接入与焦点 / `Esc` 栈规则
1. **单点热键派发（禁止重复抢事件的 `window` 监听器）**：
   - 在既有 `frontend/src/hooks/useGlobalShortcuts.ts` 与 `frontend/src/utils/terminalFit.ts` 共用组合键判定（`isGlobalAgentOsChord`）中统一新增 `Mod+Comma`（`Ctrl+,` / `Cmd+,`，同时核对 `event.key === "," || event.code === "Comma"` 并排除多余 `shiftKey / altKey`）；
   - 所有热键统一放行/避让：`e.isComposing || e.keyCode === 229`、`e.defaultPrevented`（已被消费事件）及 `hasSecurityModal`（安全确认弹窗激活时拦截非必要导航）；
   - 对齐既有 `useWorkbenchShortcuts.ts`：`Ctrl+Shift+W` 关闭当前代码标签、`Ctrl+]` / `Ctrl+J` 显隐右侧检视器、`Ctrl+\`` 切换终端画布、`Ctrl+Shift+L` 循环主题、`F2` 仅在 `[data-workspace-sidebar='true']` 且非编辑区/非 xterm 内重命名；`Ctrl+B` 在 `useGlobalShortcuts` 与 `useWorkbenchShortcuts` 中统一对 xterm `textarea` 的编辑态判定；
   - **`Alt+A` 审批聚焦**：若当前位于任意二级页面/设置页，先切回主工作台再聚焦审批停靠条；二级页面覆盖期间，针对被隐藏后台面板的布局热键（如 `Ctrl+B`、`Ctrl+]`、`Ctrl+J`）禁止在后台暗改工作台布局。
2. **严格 `Esc` 层级与焦点恢复栈**：
   - 优先级从高到低：**IME 输入法 / 安全弹窗（不可被 Esc 静默消掉） → 当前可见页面最上层弹层或抽屉 → 当前聚焦的输入/编辑控件 → 二级页面/设置页返回主工作台**；
   - 跨页不可残留隐藏抽屉拦截 `Esc`（例如在 Skills 打开抽屉后按 `Ctrl+,` 进设置，此时设置页无可见抽屉，按 `Esc` 必须直接返回主工作台，绝不先在后台关掉不可见的 Skills 抽屉）；
   - 进入二级页面/设置页时将焦点移至该页主标题/容器；返回主工作台后恢复原活跃 Goal、终端槽位及触发元素焦点。

### 2.3 主舞台同级覆盖层与 PTY 零断连验收标准
1. **同级覆盖层结构（`[拟增前端接入约束]`）**：
   - 保持 `WorkbenchShell` → `MainArea` → `WorkbenchStage` → `TerminalWorkspace` 的父节点、DOM 位置与槽位列表绝对稳定，**严禁将路由表面或主题拼接到 `key` 中**；
   - 二级页面与设置页以**同级覆盖层（sibling overlay）**挂载于主工作台旁；显示二级表面时，对整个后台主工作台交互壳置 `hidden` + `inert = true`，同时保留 WebSocket 订阅（`/ws/events`、`/ws/transcript`、`/ws/terminal`）与顶栏待审批入口；
   - 核实 `TerminalSplitGrid.tsx:125` 的 `entry.key:instance:mount` 及 `useAgentTerminal.ts:59–137` 的 `workspaceId / agentId / closing` 在往返切换期间保持不变；切回主工作台且容器恢复非零尺寸后执行一次 `fit()`；
   - **必须纳入前端 E2E 验收**：跨 4 个二级页面 × 3 种舞台模式 × 切工作区往返，断言零额外 `xterm.dispose` / WebSocket 重建 / WS 票据重申请、焦点准确恢复，以及真实关闭终端槽位时资源正常释放。（静态原型 `[仅设计示意]` 的 `innerHTML` 刷新仅用于交互演示，不构成零断连证据。）

---

## 3. 设置页（Settings · `Ctrl+,`）规范

布局结构：**左侧 `210px` 无框连续壳底 5 分组导航 + 右侧居中阅读列（`max-w-[740px]`）发丝线配置流**。设置页优先用简洁中文说明“该配置如何影响后续新 Goal 或当前外观”，将接口路径与内部实现文件标注收拢到「守护进程与诊断」分组。

### 3.1 通用与外观（General & Appearance）
- **界面外观**：`暗色 Warm Obsidian | 浅色 Warm Paper | 跟随系统`（`[已核实现状]` 复用 `useThemePreference`；选择 `跟随系统` 时按 `matchMedia('(prefers-color-scheme: dark)')` 实时解析，绝不恒定回退暗色）。
- **终端保持深色底**：`lockbay.terminalForceDark` 开关（浅色界面下保留深色终端背景）。
- **等宽字体与终端字号**：等宽字体栈只读预览 + 终端字号步进器，范围严格锁定为 **`11–16px`**（`[已核实现状]` 对齐 `layoutPrefsMigration.ts:56` 上下限）。
- **当前舞台与默认布局偏好**：
  - 明确区分**当前运行舞台模式**与**工作台持久布局偏好**（`[已核实现状]` `layoutPrefsSchema.ts:87–109` 持久化的是当前工作台布局，而非独立启动模板；右侧检视器推荐保持 `rightPanelOpen: false` 默认隐藏）。
- **关闭窗口安全保护（只读状态，不提供关闭开关）**：
  - `[已核实现状]` 由 `useCloseGuard.ts` + `CloseConfirmModal` 保护运行中终端与未保存编辑器标签；`[拟增校验]` Phase 4 需核实并补齐跨工作区活跃 Agent OS Goal 进程树的关闭前拦截，**绝不提供关闭该安全保护的开关**。

### 3.2 Agent 预设与默认模型（Agents & Models）
- **新 Goal 默认选中的官方 CLI 预设（3 款 AI CLI，从 `GET /api/agent-os/presets` 5 项中筛选呈现）**：
  - `[已核实现状]` 后端真实预设及默认出厂值（`discovery/presets.rs`、`kernel/wire.rs`、`kernel/model.rs`）：
    1. **Claude Code (`claude`)**：默认模型 **`Claude Opus 4.6`** · 默认强度 **`high`** · 声明支持 `low / medium / high / xhigh`；
    2. **OpenAI Codex (`codex`)**：默认模型 **`GPT-5.3-Codex`** · 默认强度 **`xhigh`** · 声明支持 `low / medium / high / xhigh`；
    3. **Gemini CLI (`gemini`)**：默认模型 **`Gemini 2.5 Pro`** · 默认强度 **`medium`** · 声明支持 `low / medium / high / xhigh`。
  - **模型名与强度控件真实约束**：后端并无固定模型候选枚举表，`model_name` 采用**可自由填写/留空的文本框**（占位显示预设出厂默认，留空即回退预设默认）；`resolved_path`、`model_name`、`reasoning_effort` 均允许为 `null`。
  - **生效范围声明**：此处修改持久化至独立的 `~/.lockbay/ui-defaults.toml`（`[拟增后端契约 B7]`），**仅预填新建 Goal 草稿**（`ChatComposer.tsx:79–110` 须接入消费），显式输入优先，绝不覆盖正在编辑的草稿、既有 Goal 或已运行的 CLI 子进程。（注：`PATCH /api/workspaces/{ws_id}/goals/{goal_id}/permission` 仅支持修改非终态 Goal 的必填 `permission_mode` 与可选 `reasoning_effort`，非模型热切换。）
- **自定义档案（`~/.lockbay/agents.d/*.toml`）**：
  - `[已核实现状]` 来自 `GET /api/agents/discover`（`no-store`），展示 `source = "profile"` 条目的 `id`、`preset_id`、`available`；profile 仅做预设映射，不含命令、路径或环境变量。
- **进程环境变量隔离说明（只读）**：
  - `[已核实现状]` 明确区分两类环境边界：`child_env.rs` 负责宿主机环境变量继承白名单（不直透提供方密钥、控制令牌、`daemon.token`、代理与 SSH Agent）；`kernel/model.rs` 仅在受控内核派生链路中按需注入内核专用进程凭据（如 `LOCKBAY_PROC_TOKEN`）。

### 3.3 安全策略与权限基线（Security & Policy）
- **新 Goal 默认权限档位（wire 值：`ask | accept_edits | auto | full_access`）**：
  - 仅用于新建 Goal 草稿预填；切换为 `full_access` 时呈现暖琥珀提示并注明：**不可静默跨仓库提权**，在任意新 Goal 启用 `full_access` 前须经显式确认且经服务端校验隔离 Git Worktree 资格。
- **永久不可豁免硬底线（只读锁定，无任何关闭开关）**：
  1. **`BLOCKED` 毁灭命令永久阻断**：直接、包装与编码混淆毁灭命令在全部 4 档权限（含 `FullAccess`）均强制拒绝；
  2. **`cap-std` 路径沙箱与只读边界**：工作区句柄隔离、`reference_dirs` 强制只读、`Probe / Reviewer` 不可写盘或提权；
  3. **`FullAccess` 隔离 Worktree 强约束**：非 Git 仓库 fail-closed 拒绝，绝不回退主仓库；
  4. **`policy.toml` 安全边界**：仅控制 `memory_max_bytes`，严禁通过配置文件弱化鉴权、命令策略或沙箱。
- **当前工作区默认只读参考目录（`reference_dirs`）**：
  - `[拟增后端契约 B7]` 按工作区独立隔离存储（若首版不持久化目录则退回创建 Goal 时单次指定）；硬约束对齐 `kernel/paths.rs` 与 `child_prep.rs`：**每个工作区最多 8 个**、按真实仓库根规范化与去重、拒绝敏感系统/凭据目录及工作区自身或其祖先目录，且**每次创建新 Goal 时服务端强制重验**。
- **危险命令规则自检（只读 Dry-Run · `[拟增后端契约 B6]`）**：
  - `POST /api/policy/simulate` **固定服务端上下文为「指定工作区 `ws_id` 下的新 Goal Root」**（仅接收有界 JSON `{ ws_id, command, permission_mode }`，由服务端确定工作目录与权限范围；**严禁接收任意主机路径或客户端自报能力掩码**）；
  - 当判定受运行期上下文影响（`terminal_policy.rs` `Inspect` / `policy_gate.rs` 路径与隔离依赖）时，返回静态风险并显式标注 `NEEDS_CONTEXT`；结果永不构成执行授权；
  - 严格零副作用：禁止执行命令、禁止创建/复用审批、禁止写入 `audit.db`、禁止广播事件、禁止记入日志原文或保存历史/回显原文，**严禁误调会产生审批副作用的 `POST /api/policy/check`**；
  - 原型 `[仅设计示意]` 仅对内置预设样例给出演示判定，任意未收录输入一律显示 **`未判定（需连接后端）`**，且输入框文本变化时立即清空旧判定结果。

### 3.4 快捷键（Shortcuts）
- 分组只读速查表（右对齐 `<kbd>` 键帽，与 `useGlobalShortcuts.ts`、`useWorkbenchShortcuts.ts`、`terminalFit.ts` 严格一致）：
  - **全局导航与表面**：`Ctrl+K` 命令面板、`Ctrl+B` 显隐左侧栏（统一排除可编辑输入/xterm 冲突）、`Ctrl+]` / `Ctrl+J` 显隐右侧检视器、`Ctrl+,` 打开设置、`Esc` 逐层关闭当前可见弹层/返回工作台、`Ctrl+Shift+L` 切换外观。
  - **双模式舞台与审批**：`Alt+1` 对话、`Alt+2` 终端、`Alt+3` 分屏、`Alt+A` 切回工作台并聚焦待审批停靠条、`Ctrl+\`` 切换终端画布、`Ctrl+Shift+W` 关闭当前代码标签、`F2` 侧栏重命名槽位（排除编辑区与 xterm）。
- **xterm 终端透明放行规则**：
  - `Ctrl+C` 在终端有选区时复制、无选区时直透子进程 PTY；`Esc` 在主工作台聚焦 xterm 时直透；`Ctrl+D / Ctrl+Z / Ctrl+R` 始终直透子进程 PTY。

### 3.5 守护进程、存储与诊断（Daemon & Diagnostics）
所有路径与内部实现细节统一收拢在此分组，全部路径条目首版均为只读信息标签（不触发宿主机壳打开）：
- **实例状态与鉴权边界（`[已核实现状]` + `[拟增 B6]`）**：
  - 实际回环绑定地址与端口（默认 `127.0.0.1:18420`）、`GET /api/health` 字段（`status / app / workspaces_count / total_active_agents / active_workspace_id / active_workspace / parent_pid`；明确标明计数来自 terminals，不能代替 Goal 树）；
  - `daemon.lock` 单实例锁；**`daemon.token` 于守护进程启动时轮换并以受限 ACL 落盘，前端仅在内存中持有 Bearer 令牌**；WebSocket 票据为 30 秒单次有效；
  - `Cache-Control: no-store` 边界说明：`personal.rs` 依赖显式 `MatchedPath` 清单，并非全局所有既有接口默认现状；新增 B1–B7 须显式注册并覆盖成功与全部错误响应。
- **记忆与 Worktree GC 参数（只读投影 `[拟增 B6]`）**：
  - 展示生效的 `memory_enabled` 与 `memory_max_bytes`（当 `memory_enabled=false` 或配置未加载时显式显示 `未知`，不编造数值）；
  - 展示 Worktree 回收策略参数：启动扫盘固定默认 TTL **`86400s (24h)`**，周期 GC 使用实际生效的 `LOCKBAY_WORKTREE_TTL_MS`（合法范围 `0–7 天`）。
- **轮转日志、崩溃报告与配置文件（基于实际 `<data_dir>`）**：
  - 运行日志：`<data_dir>/logs/lockbayd.YYYY-MM-DD.log`；`LOCKBAY_LOG_LEVEL`、`LOCKBAY_LOG_FORMAT` 与 **`LOCKBAY_LOG_RETENTION`（最大保留日志文件数，默认 `7` 个，范围 `1..=90`，非审计 7 天承诺）**；
  - 崩溃报告：`<data_dir>/logs/crash.log` 与 `cli-crash.log`（受限权限，仅只读标签）；
  - 配置与计划预览：`~/.lockbay/config.toml`（v1 严格只读兼容，≤ 64 KiB，拒绝符号链接/重解析点）、`~/.lockbay/ui-defaults.toml`（`[拟增 B7]`）、`GET /api/schedules/jobs`（`mode: PREVIEW`，非实际执行记录）。

---

## 4. 其余 3 个高内聚二级页面规范

### 4.1 共享 Skills 与托管 MCP 中心（Skills & MCP）
顶部两枚轻标签切换：**`共享 Skills（渐进式披露） | 托管 MCP Hub`**（单屏运行态仅展示当前标签；四联总览图 Panel A 为设计拼版，非单屏运行态）：

- **Tab A · 共享 Skills（渐进式披露）**：
  - 顶部作用域筛选胶囊：`全部 | Builtin | 用户 (~/.lockbay/skills.d) | 项目 (.lockbay/skills)` + 轻量关键词搜索；
  - **列表仅展示 `GET /api/workspaces/{ws_id}/skills` 索引字段**：`id`、`name`、`scope` 生效层级徽章（仅展示经 **`Project > User > Builtin`** 优先级覆盖后的生效项）、`trigger_summary` 一句话触发摘要。**列表不展示字节数或 Token 估算，严禁 N+1 拉取正文**；
  - 准确命名与目录规则（`[已核实现状]`）：内置技能为 **`lockbay.kernel` / `lockbay.verify` / `lockbay.diff`**；用户层为 `~/.lockbay/skills.d/<id>.toml` 或 `~/.lockbay/skills.d/<id>/SKILL.md`；项目层为 `.lockbay/skills/<id>/SKILL.md`（每层 ≤ 64 项，单文件 ≤ 32 KiB）；
  - **按需滑出右抽屉（`[拟增 B1]`）**：点击行内原生按钮触发 `GET /api/workspaces/{ws_id}/skills/{skill_id}`（服务端按工作区调用既有 `read_skill` + `validate_skill_id`，禁止手工拼路径），打开后才显示精确 `body_bytes` 与受限来源标签（不暴露敏感宿主机绝对路径）；正文以纯文本或严禁 HTML、远端资源/图片、脚本及自动跳转的安全渲染器呈现，并正确处理优先级覆盖变化与 `404 Not Found`。
- **Tab B · 托管 MCP Hub（零副作用快照 · `[拟增 B2]`）**：
  - 顶部说明集中托管真实价值：`lockbayd` 维护 stdio MCP 连接池，**复用已有热连接并隔离控制面与提供方凭据**（不声称“零冷启动”，亦不暗示子 MCP 进程无其自身配置授权）；
  - 列表项严格对齐 `McpServerSummary` 真实字段 **`id, enabled, runnable, read_only, active`**（其中 `active` 仅表示池中当前存在记录，并非健康心跳；默认超时 `idle 300s / call 30s`；配置来源、`read_only_tools`、状态历史须由 B2 新 DTO 显式提供，禁止把非 `active` 臆断为 `idle_sleep` 或 `backoff`）；
  - **首版 GET 严格零副作用**：`GET /api/mcp/hub/servers` 与 `GET /api/mcp/hub/servers/{id}/tools` 仅返回连接池快照与**已缓存**工具清单，未探测时显式为空；**移除“手动休眠回收”动作**（`reap_idle` 属池级空闲清扫而非定向强关）；
  - 如需主动探测工具，须提供独立的显式操作（如 `POST /api/mcp/hub/servers/{id}/probe` + 界面明确提示“将触发 `get_or_spawn` 与 RPC，可能受超时/忙/禁用影响”）；
  - 工具白名单与 `CapMask` 由服务端裁定，前端仅接收有界投影 **`{ name, description?, read_only }`**，绝不下发 `command`、`args`、环境变量或 `input_schema` 原文。

### 4.2 用量、预算与成本账本（Usage & Budgets）
遵循严格计量铁律（**绝不伪造换汇、绝不按 Token 估价、不统一除以 100、严格区分 `null` / 部分缺失 / 实值 `0`**）：

- **双账本严格分离（`[已核实现状]` + `[拟增 B5]`）**：
  1. **Agent OS Goal 多进程账本**（`budget_tracker.rs` + `T/usage/agent_os.rs`）：统计当前工作区各 Goal 及进程树切片的 Token、分币种费用与**多进程累计执行时长**（明确标注非墙钟、非跨重启持久历史，不承诺所有审批均停钟）；
  2. **Task 计量租约网关账本**（`R/manual/meter.rs` 5 秒租约 + `D/metering.rs` + `/tasks/{tid}/usage` & `.../usage/requests?offset=`）：独立任务级网关计量，**绝不将 5 秒心跳当作 Agent OS Goal 的在线证明，亦不可把 `null` 推断为“未接网关”**。
- **顶部轻统计条（单行 4 槽）**：
  1. **累计已知 Token**：服务端宽整数总计（超 JS 安全整数按无损字符串传输），另行标注 `missing_tokens` 缺报笔数，严格区分 `null`（全缺报）与实报 `0`；
  2. **多币种实报费用**：按币种分列整数 `minor`（按 ISO 精度格式化：如 `USD/CNY` 2 位、`JPY` 0 位；**未知精度币种直接显示原始 `minor` 整数 + 币种码**），绝不合并换汇；
  3. **多进程累计执行时长**：标注来源为进程累计时长（非墙钟）；
  4. **预算熔断与报告覆盖态**：清晰区分网关、直连、缺报、已耗尽（`Goal usage budget exhausted`）与未知来源；存在缺报时明示「stdout 路径过滤零 token 并可能缺报，无法保证对账外消费封顶」。
- **双维度账本切换**：**`按 Goal 维度 | 按 Provider / 模型维度`**
  - **Goal 维度**：每行以原生 `<button aria-expanded>` 展开进程树切片（`Root / Worker / Probe / Reviewer`），进度条仅在**相同币种**下比较 `usage_limits.cost`（绝不把多币种 Goal 换算为 USD）；
  - **Provider / 模型维度**：基于 `goal_usage_by_process` 按每个进程的**真实 `preset_id / model_name`** 归组（缺失或非官方归入 `未知 / 其他`，绝不把整棵子树归给 Root）；服务端单快照分页聚合，汇总与明细算术恒等、零重复加总。
- **硬限额口径（`usage_limits` · 存量只读 / 新建可配）**：
  - 统一使用真实字段 **`usage_limits: { tokens?, cost?: { currency, minor } }`**（正整数限额、三位大写币种、单费用限额仅对应单一币种、异币结算冲突；顶层 `deny_unknown_fields`，废止 `meter_limits`）；
  - **定稿策略：仅新建 Goal 时可配置 `usage_limits`，存量 Goal 在本页严格只读展示**（移除活跃 Goal“应用限额”假保存；明确 Agent OS 触达已知上限后内核级联置 `FAILED`，原因为 **`Goal usage budget exhausted`**，`Task budget exhausted` 仅属手工 Task 计量模块）。若未来确需活跃 Goal 热改限额，须另立后端增量并覆盖：乐观并发版本、终态拒绝、清空语义、已耗/在途请求及降至已耗以下二次确认、同事务更新 Goal 与限额账本并立即执行/广播、失败回读，绝不以本地进度条冒充硬限额生效。

### 4.3 Worktree、回收策略与本机全局安全审计（Worktrees & Audit）
上下双区以发丝线分隔，明确各自作用域（上半区工作区级，下半区本机全局级）：

- **上半区 · 隔离 Worktree 只读台账与回收策略说明（`[拟增 B3]`）**：
  - **首版权限边界（解耦桌面与内核仲裁）**：现有 `/api/workspaces/{ws_id}/worktrees/{id}/diff|merge|DELETE` 中 5 秒为 `lock_worktrees` 等待超时而非操作时限，`manual/lifecycle.rs` 仅查 `runs` 标志，无法保证内核 `roots / children / SpawningSet` 空闲，通用合并亦未执行 `merge_arbiter.rs` 规则；**禁止将内核进程身份下放桌面，亦禁止硬编码 `target_branch = main`**。因此首版对 `proc-*` Worktree **仅开放列表与只读 `查看 Diff`，隐藏/禁用直接合并、直接拆解与手动 GC，并在 UI 明示解锁条件**；
  - **准确 GC 口径（`kernel/gc.rs`、`gc_worktree.rs`、`kernel_maint.rs`）**：
    - 默认 TTL 为 `24h (86400s)`：启动扫盘固定默认 TTL，周期 GC 受 `LOCKBAY_WORKTREE_TTL_MS`（`0–7 天`）控制；
    - 扫描顺序为「先扫盘 → 取 `roots / children / SpawningSet` 存活快照 → 跳过 live → 删除前二次复查」；非 live 且 Goal 已终态、非 Worker 或无记录可直接清理；**仅非终态 Goal 的非 live Worker 按 `updated_at` 计算 TTL**；成功合入后可即时拆解，GC 本身不读取 `merged` 标志；**不承诺所有失败都保留一天，亦不将倒计时当作保证**；
  - **分支名与列表字段**：统一使用真实分支前缀 **`lockbay/proc-*`**（废止 `lb/wt-*`）；列表由服务端提供 `as_of`、实际生效 `effective_ttl_ms`、可空 `expires_at`、`retention_reason` 与显式 `unknown` 来源/状态（无证据时不推定 `merged` 或 `pending`）；
  - **后续独立桌面仲裁与手动 GC 解锁条件（不在首版裸接）**：
    - 合并/拆解契约须复验 `ws / owner_type / goal / proc / 冻结 40 位 snapshot_commit SHA / 当前 target_branch`，复用 `merge_arbiter` 规则并返回 `can_merge / can_teardown`、禁用原因与真实结果（核验 `merged/removed` 与 `detail`，不以 HTTP 200 代成功）；拆解未合并变更须显式确认，状态过期/关闭/锁忙绝不移除行，冲突可刷新；
    - 手动 GC 不得裸封装 `gc_worktrees`（其读库失败与缺记录合流且时间解析失败按过期），面向用户的清理须固定服务端策略（不收客户端 TTL/路径）、遇未知状态跳过并报错、校验受管根/归属/指针/符号链接与重解析点、严守锁序（短取 scope 释 registry → 限时取工作树锁 → 阻塞任务持锁至发布并重验租约/关闭态，遵守内核合并串行与 board 顺序，绝不在 registry/board 锁内等工作树锁或二次重入），并覆盖创建/取消/并发 GC/合并冲突/中断与重试测试；`GcReport` 真实字段仅为 `{ stale_processes_reaped, worktrees_removed }`。
- **下半区 · 本机全局 7 天滚动安全审计日志（`audit.db` · `[拟增 B4]`）**：
  - 标题明确标注：**`本机全局审批 / 停止记录 · audit.db 7 列只读 · no-store · 零原文`**（`events` 表无 `ws / goal / proc` 列，不宣称覆盖全部内核策略判定，无工作区时仍可独立查阅）；
  - 严格对齐 `crates/lockbay-store/src/audit.rs` **真实 7 列**：`utc_ms, event_id, correlation_id, action, result, reason_code, reuse_scope`；
  - 筛选枚举 100% 忠实于表约束：**`result` 仅 `全部 | pending | approved | denied | reused | stopped`**（彻底移除 `ALLOWED / FULL_ACCESS / BLOCKED` 及进程列/进程检索；明示 `denied` 包含 `decision / cancelled / inactive`，不等同策略硬拒绝）；`reason_code` 为 `requested / decision / cancelled / inactive / worker / hook / kill / drain`；`reuse_scope` 为 `none / task`；保留 11 类 `action`；
  - 串联与分页规则：点击完整 `correlation_id`（界面短码仅用于展示）串联高亮同一关联的已有记录（不保证全链路无缺失）；分页采用严格双降序游标 **`(utc_ms, event_id)`**（`before_utc_ms` + `before_event_id`）+ 有界 `limit` + 参数绑定 + 16 字节统一无损 hex 编码；
  - 只读安全打开与错误显性化：新建独立连接 `SQLITE_OPEN_READ_ONLY | SQLITE_OPEN_NOFOLLOW`、`PRAGMA trusted_schema = OFF`、`500ms busy_timeout`，校验 `user_version=1` 与枚举、7 天时间窗、短快照，**绝不调用兼带写入/建表/清理的 `audit::record`**；前端显式区分「尚无审计库 / 库锁忙 / 读取异常」与正常空列表（全部错误响应带 `no-store`）。

---

## 5. 前后端契约边界盘点（严格区分现状与拟增）

> **统一路由与鉴权约束**：所有拟增端点 B1–B7 均挂载于 `crates/lockbay-daemon/src/api.rs` 的 **protected desktop** 路由组，沿用 `security.rs` Bearer 鉴权与 Host/Origin/Content-Type 约束（绝不使用网关或内核 RPC 身份），并显式注册 `Cache-Control: no-store` 覆盖成功及鉴权/参数/冲突/服务错误响应；针对 GET 查询过滤（B4）与 PATCH JSON 请求体（B7）须独立校验，不得照搬 `personal` guard 的查询/方法限制。

### 5.1 `[已核实现状]` 现有可直接复用的后端能力（基线 `502c0af`）

| 目标页面 / 模块 | 现有已核实接口 | 真实响应形态、缓存与边界说明 |
| :--- | :--- | :--- |
| 设置 · 通用与外观 | 本地 `localStorage`（`useThemePreference` / `useLayoutPreferences`） | 暗/浅/跟随系统（`matchMedia`）、终端深色、字号 **`11–16px`**、持久工作台布局 |
| 设置 · Agent 预设 | `GET /api/agent-os/presets` | **裸数组**（5 项含 `claude/codex/gemini/shell/custom`），每项 8 字段：`preset_id, label, executable, available, resolved_path, model_name, reasoning_effort, supported_reasoning_efforts`；不在 `no-store` 清单 |
| 设置 · 自定义档案 | `GET /api/agents/discover`（`no-store`） | `{ agents: [{ id, preset_id, source ("builtin"\|"profile"), available }] }` |
| 设置 · 活跃 Goal 权限调整 | `PATCH /api/workspaces/{ws_id}/goals/{goal_id}/permission` | 返回 `GoalView`；仅改非终态 Goal 的必填 `permission_mode` 与可选 `reasoning_effort`，非模型热切或预算修改 |
| 设置 · 守护进程健康与预览 | `GET /api/health`、`GET /api/workspaces`、`GET /api/schedules/jobs` | `health` 含 `status/app/workspaces_count/total_active_agents/active_workspace_id/active_workspace/parent_pid`（计数来自 terminals，非 Goal 树）；`workspaces` 为 `Snapshot`；`jobs` 为 `{ as_of, jobs: [{ id, cron, action, enabled, mode, next_at }] }`（`mode: PREVIEW`，非执行记录）；三者不在 `no-store` 清单 |
| Skills 中心（索引） | `GET /api/workspaces/{ws_id}/skills` | `SkillIndex { version, skills: [{ id, name, trigger_summary, scope }] }`（`builtin/user/project`，无字节/路径/Token） |
| MCP Hub（声明列表） | `GET /api/mcp/servers`（`no-store`） | `{ servers: [{ id, transport: "stdio", status: "DECLARED" }] }`（不能据此判在线） |
| 用量账本（Agent OS 明细） | `GET /api/workspaces/{ws_id}/goals` + `.../goals/{gid}/processes` + `GET .../processes/{pid}/usage`（仅后者 `no-store`） | `goals` / `processes` 为裸数组，`usage_limits` 在 Goal；进程 usage 含 `process_id, goal_id, tokens (nullable), costs (currency->minor), requests, missing_tokens, missing_cost` |
| 用量账本（Task 独立账本） | `GET /api/workspaces/{ws_id}/tasks/{tid}/usage` + `.../usage/requests?offset=`（均 `no-store`） | Task 独立网关计量（非 Goal 明细）：`MeterStatus` 展平 Usage + `requests/missing_tokens/missing_cost`；回执裸数组 `{ request_id, attempt, tokens?, cost? }`，`offset` u32 默认 0，每页最多 50 |
| Worktree 基础路由 | `GET .../worktrees/{id}/diff`、`POST .../worktrees/{id}/merge`、`DELETE .../worktrees/{id}` | 返回 `Diff / Merged / Removed`（须检查 `merged/removed` 与 `detail`，不以 HTTP 200 代成功；5s 为 `lock_worktrees` 等待超时；对 `proc-*` 首版仅开放只读 Diff，见 §4.3） |

### 5.2 `[拟增后端契约]` Phase 4 Backend-First 最小增量清单（未冻结，须全量 `no-store`）

> **兼容性铁律**：`~/.lockbay/config.toml` v1 与 `policy.toml` v1 实行严格 `deny_unknown_fields`，绝不扩字段；前端可写默认偏好独立落盘至 `~/.lockbay/ui-defaults.toml` v1（固定私有目录、限长、拒符号链接/重解析点、严格字段、受限临时文件原子替换、串行/版本冲突处理、禁写命令/环境/密钥）。

| 编号 | 拟增端点 | 归属页面 | 核心契约与安全验收要点 |
| :---: | :--- | :--- | :--- |
| **B1** | `GET /api/workspaces/{ws_id}/skills/{skill_id}` | Skills & MCP | 按工作区委托既有 `read_skill` + `validate_skill_id`（禁拼路径），返回生效 `SkillDocument` + `body_bytes` + 受限来源标签；处理覆盖变化与 `404`。 |
| **B2** | `GET /api/mcp/hub/servers`<br>`GET /api/mcp/hub/servers/{id}/tools`<br>（可选显式 `POST .../probe`） | Skills & MCP | GET 严格零副作用返回池快照（`McpServerSummary` + 扩展配置/超时/只读工具白名单）与已缓存工具；主动探测独立显式接口并标明触发 `get_or_spawn`；工具仅投影有界 `{ name, description?, read_only }`，禁下发 `command/args/env/input_schema`。 |
| **B3** | `GET /api/workspaces/{ws_id}/worktrees`<br>（后续独立仲裁：桌面合并/拆解/受控 GC） | Worktrees & Audit | 列表返回 `as_of / effective_ttl_ms / expires_at? / retention_reason / ownership / unknown / can_merge / can_teardown / disabled_reason`；后续写操作与手动 GC 须复用 `merge_arbiter` 规则、遇未知跳过并报错、严守锁序。 |
| **B4** | `GET /api/audit/events?before_utc_ms=&before_event_id=&limit=&result=&action=&correlation_id=` | Worktrees & Audit | `(utc_ms, event_id)` 双降序游标 + 有界 `limit` + 参数绑定 + 16 字节统一编码；只读连接 `READ_ONLY \| NOFOLLOW` + `trusted_schema=OFF` + `500ms busy_timeout` + 7 天窗；分离无库/忙/错与空列表；覆盖同毫秒、过滤换页与错误 `no-store` 测试。 |
| **B5** | `GET /api/workspaces/{ws_id}/usage/summary` | 用量与预算 | 单快照服务端聚合（复用 `goal_usage_by_process` 按进程真实 `preset/model` 分组），分币种整数 `minor` 与宽整数无损总额，明确分离 Agent OS 账本与 Task 网关态，区分 `null`/部分缺报/实值 `0`。 |
| **B6** | `GET /api/diagnostics`<br>`POST /api/policy/simulate` | 设置（诊断与安全） | `diagnostics` 只读投影脱敏运行态（实际监听、`memory_enabled`、`memory_max_bytes` 含显式未知、`worktree_ttl_ms`、`<data_dir>` 日志文件数上限与路径，零令牌）；`simulate` 固定 `ws_id` 新 Goal Root 上下文、零执行/审批/审计/日志落盘。 |
| **B7** | `GET/PATCH /api/settings/defaults` | 设置（Agent 与安全） | 读写独立 `~/.lockbay/ui-defaults.toml` v1：`selected_preset_id`、按 preset 存 `{ model_name?, reasoning_effort? }`、`default_permission_mode`（wire 枚举）、按工作区隔离的 `reference_dirs`（最多 8 个、去重规范化、拒敏感/自身/祖先、创建重验）；仅预填新 Goal 草稿，`FullAccess` 不可静默跨仓提权。 |

---

## 6. 前端实施薄客户端拆分与体量预警（单文件 ≤ 250 行）

待后端按 B1–B7 冻结契约后，前端严格遵循 `components -> hooks -> services -> types` 四层单向依赖接入，复用既有 `frontend/src/types/agentOs*` 与 `createTransport`：

- **前置重构预警（必做，禁止直接堆分支）**：
  - `[已核实现状]` 当前关键壳层文件已接近 250 行上限：`WorkbenchShell.tsx`（**233 行，仅余 17 行**）、`WorkbenchStage.tsx`（**234 行，仅余 16 行**）、`useWorkbenchControllers.ts`（**231 行，仅余 19 行**）。
  - 接入二级覆盖层与 `Mod+Comma` 前，必须**先抽离壳层表面组合组件与热键配置表**，禁止在原有 3 个文件直接堆砌条件分支导致越线。
- **按领域拆分的 4 层模块规划**：
  - **`types/`**（按域拆分，零 `any`）：`settingsDefaults.ts`（defaults + diagnostics）、`skillsHub.ts`（skills + MCP）、`usageLedger.ts`、`worktreesAudit.ts`；
  - **`services/`**（薄请求层，复用 transport）：`settingsApi.ts`、`skillsHubApi.ts`、`usageLedgerApi.ts`、`worktreesAuditApi.ts`；
  - **`hooks/`**（按当前挂载页激活，按 `ws_id + filter + cursor` 丢弃过期异步响应）：`useSecondaryRoute.ts`（同级覆盖层、`Esc` 焦点栈、返回恢复）、`useSettingsDefaults.ts`、`useSkillsMcpHub.ts`、`useUsageLedger.ts`、`useWorktreesAudit.ts`；
  - **`components/`**（页面仅收 typed props，零反向导入、零预建未消费导出）：`SettingsPage.tsx` + 5 分组子组件、`SkillsMcpPage.tsx` + `SkillDisclosureDrawer.tsx` + `McpToolsDrawer.tsx`、`UsageBudgetsPage.tsx` + `UsageGoalRow.tsx`、`WorktreesAuditPage.tsx` + `AuditTimelineSection.tsx`。
- **实施期必跑门禁**（不可从设计阶段提前宣称通过）：`pnpm check:unused`（knip）、`tsc --noEmit`、Biome lint/format、四层依赖方向校验、全仓 `≤ 250` 物理行、`≤ 5` 参数、认知复杂度 `≤ 12` 及离线 Chromium E2E（含 PTY 零断连与 AA 对比度）。

---

## 7. 交付视觉资产与静态交互原型索引（`[仅设计示意]`）

| 资产文件 | 规格与覆盖范围 |
| :--- | :--- |
| [v2_08_settings_page_dark.png](./v2_08_settings_page_dark.png) | `1440×900` Warm Obsidian 暗色设置页：左侧 5 分组无框导航 + 右侧「Agent 预设与新 Goal 默认值（真实默认值 `Claude Opus 4.6 / high`、`GPT-5.3-Codex / xhigh`、`Gemini 2.5 Pro / medium`，可自由输入模型名，全系 `low/medium/high/xhigh`）+ `agents.d` 档案 + 安全策略永久硬底线」。 |
| [v2_08_settings_page_light.png](./v2_08_settings_page_light.png) | `1440×900` Warm Paper 同源浅色设置页：文字色与装饰色分离，经离线 Chromium 实测全部徽章、链接与次文对比度 **≥ 4.5:1 (WCAG AA)**。 |
| [v2_09_secondary_pages_overview.png](./v2_09_secondary_pages_overview.png) | `2360×1624` 四联高清设计总览画板（Panel A / D 为设计拼版，非单屏运行态）：A. Skills 生效索引（无列表 Token 估算，抽屉按需披露 `body_bytes`）& MCP Hub 零副作用快照；B. 双账本分离 + 单一数据源算术恒等 + 只读 `usage_limits`；C. `lockbay/proc-*` 只读台账与 `audit.db` 真实 7 列；D. 通用外观（`11–16px`）、精确快捷键（`Ctrl+Shift+W`）与守护进程脱敏诊断。 |
| [secondary_pages_prototype.html](./secondary_pages_prototype.html) | 单文件自包含静态交互原型（纯内联 CSS/JS/SVG、零外网请求、≤ 180 KB、样式严格封装于 `.lb-app` 且零 `:root` 定义；仅保留独立页面演示必需的 `html, body` reset 例外；界面显式标注「仅静态演示 · 本次会话有效」）。 |
