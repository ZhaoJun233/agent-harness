# Agent Harness 前端重构计划（基于 `7807b14` 基线与 Orca 设计对标）

> [!IMPORTANT]
> **计划状态与交付验收基线（✅ Phase 0–5 已交付并经 Owner 确认通过）**：本文件归档于 `docs/plans/FRONTEND_REFACTOR_PLAN.md`，承接原全链路实施计划 [IMPLEMENTATION_PLAN.md](./IMPLEMENTATION_PLAN.md)（Milestone 0–4，`7807b14`）。Phase 0–5 已于 `2026-11-28` 完成交付与第二轮定向整改（本地提交 `6474b08` / `b3a93f5` / `7a8bd05`），通过全栈门禁 `scripts/verify.py`、13 态实机视觉复审（`13/13 PASS`、`console_errors = []`、`page_errors = []`）及 Owner 确认放行（详情见第 11 章）。全周期严守零业务 Rust、零 SQLite/WS 改动、零新增前端 npm 依赖，Phase 5 仅增补受保护的只读工作区文件列表与预览接口。视觉规范融合 **ElevenLabs UI（Dark 暖炭黑 ↔ Light 暖纸白）× Orca IDE**，设计稿归档于 [Agent Harness — Frontend Refactor UI (v2)](https://www.figma.com/design/nSaVd5docRSQyuTNVefRz7) 与 [FIGMA_DESIGN_REVIEW.md](../design/FIGMA_DESIGN_REVIEW.md)。

---

## 1. 基线核验与验收边界声明（已核实事实）

### 1.1 仓库与提交基线（零漂移）
- **产品仓库**：`E:/item/myAgent`
- **当前分支与提交**：`main` 分支，HEAD 为 `7807b14d6aff134e7fbcb70720ca2a150968cf83`（简称 `7807b14`）。
- **工作树状态**：代码仓库基线未做任何代码改动（仅 `docs/`、`AGENTS.md`、`README.md` 完成文档规划与归档）。
- **基线一致性核验**：与 `E:/item-review/myAgent-7807b14-review/manual-boundary/visual/shots/manifest.json` 中记录的 `candidate_sha`（`7807b14d6aff134e7fbcb70720ca2a150968cf83`）及 `sidecar_sha256`（`0378FCBCEB3C61D041C9CE4403A9DD9F762A81735798F493CD403CF76A1F5C61`）完全对齐，**零代码基线漂移（0 drift）**。

### 1.2 截图资料范围区分
1. **Owner 附带截图（非待重设计 UI）**：
   - 路径：`C:/Users/zhao/AppData/Roaming/orca/agent-session-attachments/64eb33ec-222b-44af-8c60-a43310a2b77a/orca-paste-1795844723137-5e851092-bff3-4564-bc8e-f94e6d79e196.png`
   - 核实结论：该截图为浅色主题 **Orca 桌面客户端**界面（位于 `AgentDevelopment / main` 项目的 `Agent开发执行` 对话标签页），画面正文为本轮交付执行报告（涵盖隔离构建 `agent-harness.exe` / Sidecar 自举、`codex-cli 0.172.0` 冒烟、5 张截图摘要及人工点验入口 A），**不是 Agent Harness 应用自身 UI**。
2. **现状前端视觉基线（唯一评估来源）**：
   - 清单：`E:/item-review/myAgent-7807b14-review/manual-boundary/visual/shots/manifest.json`
   - 实测 5 张 PNG 截图：
     - `01-overview-desktop.png`（`1440×900`，Sidecar 启动挂载 `sandbox-repo` 后的空任务主工作台概览）
     - `02-codex-running-terminal.png`（`1440×900`，真实 `codex-cli` 接管任务后 `agent-1` 运行中状态）
     - `03-diff-drawer.png`（`1440×900`，打开 `DiffDrawer` 查看 Codex 任务变更与运行日志）
     - `04-narrow-1024x680.png`（`1024×680`，按 `src-tauri/tauri.conf.json` `minWidth/minHeight` 验证窄窗口布局）
     - `05-startup-guard-offline.png`（`1440×900`，Sidecar 停止后重载页面的 `StartupGuard` 离线探测态）

### 1.3 当前验收边界与人工批注核查
- 依据 `E:/item-review/myAgent-7807b14-review/manual-boundary/manual-boundary-report.md`、`acceptance.json` 与 `human-signoff.json`：
  - **自动化与集成冒烟已通过**：`pytest` 151 passed / 2 skipped、`vitest` 9 文件 30 passed、`cargo check` 通过、Tauri Release 构建与真实 Sidecar 自举成功、`codex-cli 0.172.0` 端到端创建文件/合并/Worktree 安全清理通过，Playwright 记录 `console_errors = []`、`page_errors = []`。
  - **人工签收边界**：`human-signoff.json` 于 `2026-11-28T05:44:26Z` 记录直签放行（`decision: "Accepted"`, `user_statement: "通过"`），但显式标记 **`visual_annotations_saved: false`**。
  - **相邻批注目录核查**：`E:/item-review/myAgent-7807b14-review/manual-boundary/visual/annotations/` 目录存在，但**当前为空（0 个文件）**，未见 Owner 保存的任何打点视觉批注或整改 JSON/MD。
- **治理边界声明**：绝不将自动化门禁通过或基础功能放行推断为“前端视觉与交互设计已达标”。Owner 已于 `2026-11-28` 确认全部 8 项关键决策（D1 修订 + D2–D8，详见第 9 章）；最终视觉签收仍须在重构落地后通过重拍多状态截图与独立视觉批注工作台由人工完成。

---

## 2. 现状前端架构、状态归属与硬性工程约束（已核实事实）

### 2.1 自动化门禁与架构红线
核实自 `E:/item/myAgent/AGENTS.md`、`docs/specs/CLEAN_CODE.md`、`backend/tests/test_architecture.py`、`backend/tests/test_architecture_fe_rust.py`、`backend/tests/test_architecture_ts_budgets.py`、`scripts/check_ts_budgets.mjs`、`frontend/biome.json`、`frontend/tsconfig.app.json`：

1. **目录白名单（`test_architecture_fe_rust.py`）**：
   - `frontend/src/` 顶层**仅允许** 4 个目录（`types/`、`services/`、`hooks/`、`components/`）与 5 个根文件（`App.tsx`、`main.tsx`、`vite-env.d.ts`、`index.css`、`App.css`）。
   - **禁止**在 `frontend/src/` 下新增 `utils/`、`lib/`、`store/`、`styles/`、`assets/` 等顶层目录；需要拆分模块时必须归入上述 4 个允许目录内（或使用其子目录）。
2. **四层单向依赖（`test_architecture_fe_rust.py`）**：
   - 依赖流向：`components/ ──▶ hooks/ ──▶ services/ ──▶ types/`（允许上层向下引用共享契约层 `types/`）。
   - 严禁逆向依赖；严禁 `components/` 或根文件（含 `App.tsx`）直接导入 `services/`；除 `services/` 外严禁直接调用 `fetch(...)` 或 `new WebSocket(...)`。
3. **物理体量与 AST 预算（`test_architecture.py` + `check_ts_budgets.mjs` + `biome.json`）**：
   - 单 `.ts` / `.tsx` / `.py` 源文件 **`<= 250` 行**；
   - 单函数/组件形参数 **`<= 5` 个**（含类的隐式 `this`/`self`）；
   - 单类公开方法数 **`<= 5` 个**；
   - Biome 认知复杂度 **`<= 12`**；禁止 `any`、非空断言 `!`、`@ts-ignore`/`@ts-expect-error`/`@ts-nocheck`、禁止引入 `redux`/`@reduxjs/toolkit`；
   - TS 开启 `strict: true` 与 `noUncheckedIndexedAccess: true`。
4. **桌面外壳零业务 Rust（`test_architecture_fe_rust.py`）**：
   - `src-tauri/src/` 仅允许 `lib.rs` 与 `main.rs`（`<= 250` 行），`capabilities/default.json` 保留 `core:default`、`core:window:allow-close`、`core:window:allow-destroy`，禁止 `shell:*` WebView 权限。

### 2.2 前端现有模块体量与预算余量表（实测）

| 层级 | 文件路径（相对于 `frontend/src/`） | 核心职责 / State Owner | 实测行数 | 250 行余量 | 预算风险 |
| :--- | :--- | :--- | :---: | :---: | :--- |
| `hooks` | `hooks/useHarnessState.ts` | 核心全局状态、WS 订阅、刷新协调、关窗守卫挂载 | **249** | **1** | **极高（已触顶）** |
| `entry` | `App.tsx` | 顶层编排、本地预设/分屏/自动回炉/弹窗与抽屉 Ref | **242** | **8** | **极高** |
| `hooks` | `hooks/useWorktreeDiff.ts` | Diff/日志加载状态、Tab 同步决策、merge/remove 执行 | **241** | **9** | **极高** |
| `services` | `services/wsClient.ts` | `/ws/events` 与 `/ws/terminal/{id}` 重连及帧校验 | **232** | **18** | **高** |
| `components` | `components/Toolbar.tsx` | 顶部全量工作区、预设、分屏、回炉、任务、WS 状态栏 | **227** | **23** | **高** |
| `services` | `services/apiClient.ts` | 18 个 REST 端点、`X-Harness-Client` 注入、Zod 校验 | **206** | **44** | 中 |
| `components` | `components/DiffDrawer.tsx` | 右侧 Diff/日志双标签抽屉与底部合并/清理栏 | **203** | **47** | 中 |
| `types` | `types/requests.ts` | 请求/响应 Zod Schema（与后端 `models/requests.py` 1:1） | 198 | 52 | 中 |
| `types` | `types/protocol.ts` | 枚举、实体与 6 类 WS 事件 Zod Schema | 196 | 54 | 中 |
| `hooks` | `hooks/useAgentTerminal.ts` | `xterm.js` + `FitAddon` + `ResizeObserver` + 智能 `Ctrl+C/V` | 193 | 57 | 中 |
| `types` | `types/diff.ts` / `types/diffPath.ts` | Unified Diff 纯函数解析、抽屉同步决策纯函数 | 190 / 179 | 60 / 71 | 低 |
| `services` | `services/apiErrors.ts` | 错误码分类、`PORT_CONFLICT`/PID 冲突判定与全局注入读取 | 190 | 60 | 低 |
| `components` | `components/TaskFormModal.tsx` | 新建 / 改词重试任务模态框 | 184 | 66 | 低 |
| `hooks` | `hooks/snapshotSync.ts` | REST 快照与飞行中 WS 事件重放防乱序协调器 | 180 | 70 | 低 |
| `hooks` | `hooks/useCloseGuard.ts` | Tauri `onCloseRequested` + `beforeunload` 关窗守卫 | 177 | 73 | 低 |
| `hooks` | `hooks/useHarnessActions.ts` | `busyKeys` 并发计数与全部写操作封装 | 168 | 82 | 低 |
| `components` | `components/WorkspacePickerModal.tsx` | 盘符切换与目录浏览弹窗 | 167 | 83 | 低 |
| `hooks` | `hooks/useHealthBootstrap.ts` | 首屏 `/api/health` 轮询与 Sidecar 事件监听 | 158 | 92 | 低 |
| `components` | `components/StartupGuard.tsx` | 启动过渡与端口冲突/Sidecar 故障页 | 119 | 131 | 低 |
| `components` | `components/TerminalPane.tsx` | 单终端窗格头栏、报错条与 `xterm` 挂载容器 | 105 | 145 | 低 |
| `hooks` | `hooks/useWorkbenchLayout.ts` | 槽位构建、`upsert*` 与抽屉目标解析纯函数 | 100 | 150 | 低 |
| `components` | `components/TaskCard.tsx` | 单任务卡片与操作按钮 | 98 | 152 | 低 |
| `components` | `components/ApprovalModal.tsx` | 高危审批队列弹窗与任务级免问勾选 | 92 | 158 | 低 |
| `components` | `components/TaskBoard.tsx` | 固定 `w-80` 左侧任务看板与筛选 Tab | 91 | 159 | 低 |
| `components` | `components/DiffFileViewer.tsx` | 文件级 Hunk 红绿 Diff 渲染 | 88 | 162 | 低 |
| `components` | `components/CloseConfirmModal.tsx` | 关窗二次确认弹窗 | 44 | 206 | 低 |
| `entry` | `index.css` / `main.tsx` / `hooks/useWorkspaceMetadata.ts` | 基础底色/滚动条 / React 入口 / 工作区版本游标 | 16 / 16 / 15 | — | 低 |

> **关键约束推论**：`useHarnessState.ts`（249 行）、`App.tsx`（242 行）、`useWorktreeDiff.ts`（241 行）、`Toolbar.tsx`（227 行）与 `apiClient.ts`（206 行）无直接扩写空间，**Phase 0 必须先进行无行为变更的结构拆分减压，再在 Phase 1–5 依次推进双主题、侧栏工作区树、终端保活、右侧统一检视面板与只读文件预览**。

### 2.3 现有前后端契约基线与 Phase 5 最小只读扩展边界
1. **现状冻结契约（Phase 0–4 零修改，Phase 5 继续保持兼容）**：
   - **HTTP REST（18 个现有桌面调用）**：`GET /api/health`（公开指纹 `app: "agent-harness"`, `parent_pid`）；受 `X-Harness-Client: desktop-ui` 保护的 `/api/workspace/browse`、`POST /api/workspace`、`GET /api/presets`、`/api/tasks`（含 `retry`/`log`）、`/api/agents`（含 `start`/`kill`）、`/api/orchestrator/{start,stop}`、`/api/worktrees/{id}/{diff,merge}`、`DELETE /api/worktrees/{id}`、`/api/approvals`。
   - **WebSocket & SQLite**：`/ws/events` 6 类事件、`/ws/terminal/{agent_id}` 与 `BlackboardDB` 表结构全周期冻结不变。
2. **Phase 5 批准新增的最小只读工作区文件契约（D6）**：
   - 因现状 `GET /api/workspace/browse`（`backend/core/fs_browser.py`）仅返回子目录列表不返回文件且前端严禁直连文件系统（零业务 Rust 铁律），Phase 5 放开新增以下 2 个只读 REST 端点（受 `X-Harness-Client` 保护，强制 `resolve()` 路径防越界/防 symlink 逃逸与敏感文件脱敏）：
     - `GET /api/workspace/files?path=<rel>&worktree_id=<optional>` → `WorkspaceFilesResponse`（懒加载单层目录/文件节点）；
     - `GET /api/workspace/file?path=<rel>&worktree_id=<optional>` → `WorkspaceFilePreviewResponse`（文本文件内容预览；`.env*`/`*.pem`/`*.key` 脱敏拦截；二进制与 >256KB/2000 行截断）。

---

## 3. 已核实的视觉、交互与代码根因矩阵（Verified Findings）

| 编号 | 级别 | 截图实证（`01`–`05`） | 关联代码与精确根因 | State Owner & 契约 |
| :--- | :---: | :--- | :--- | :--- |
| **F1** | **P0** | **`1024×680` 布局挤压与运行态终端顶栏溢出风险**：图 `04` 顶栏被迫折为 2 行（~100px，占 680px 高度近 15%），右留白散乱；左侧看板仍占 ~315px（31% 宽），2 分屏每窗格仅 ~335px，`xterm` 单行仅 ~39 列，英文日志频繁断词换行（`codex_/login`、`re/freshed`、`a/lready`）。对比图 `02` 运行态终端顶栏含 7 个控件（1440px 下已超 420px），在 335px 宽下必然换行错位或裁切。 | `Toolbar.tsx` L68 `flex-wrap` 无分层收纳；`TaskBoard.tsx` L36 死锁 `w-80 shrink-0` 且无折叠/调宽；`App.tsx` L86 固定 `grid-cols-2` 无单窗格展开或窄屏标签切换；`TerminalPane.tsx` L38–L92 运行态 7 按钮/徽标平铺；`useAgentTerminal.ts` L104 硬编码 `fontSize: 13`。 | `App.tsx` 持有 `paneCount`；无侧栏折叠/宽度/展开窗格状态；后端无影响。 |
| **F2** | **P0** | **CLI 预设作用域与编排运行态语义割裂**：图 `01` 顶栏高亮 `claude`，但空闲终端槽位徽章显示 `shell`；图 `02` 中 `agent-1` 正在跑 `codex` 任务，顶栏仍高亮 `claude` 且主按钮仍显示绿色 `全部启动`（未呈现运行中/停止态）。 | 1) `App.tsx` L30–L47 将 `selectedPreset` 仅作为本地待选态，而 `useWorkbenchLayout.ts` L59–L71 `buildVisibleSlots` 对已存在后端槽位保留其默认 `preset_id: "shell"`；2) WS 六类事件不含编排状态事件，`useHarnessState.ts` L186–L190 仅在 `orchestratorRunningRef.current && slot.status === "FAILED"` 时同步 `/api/agents`，外部（如冒烟脚本或另一端）触发 `/api/orchestrator/start` 后，前端仅收到 `agent_status` 而未同步 `orchestrator_running`。 | `App.tsx`（`selectedPreset`）、`useHarnessState.ts`（`orchestratorRunning`）、WS 六事件无 `orchestrator_state`（现有 `GET /api/agents` 返回权威布尔值）。 |
| **F3** | **P0** | **`StartupGuard` 漏传 `onExit` + 离线态缺故障分层**：图 `05` 在 Sidecar 停止后仅显示平静蓝点“正在唤醒本地多 Agent 引擎 / 第 1 次探测”，无故障超时降级、排查入口或诊断复制，按钮上方留白约 45px 显空，探测 URL 对比度偏低。 | **代码实证缺陷**：`StartupGuard.tsx` L9, L99–L107 已实现 `isError && onExit` 时的「退出应用」按钮，且 `useCloseGuard.ts` L159–L176 已暴露 `exitApp`，但 **`App.tsx` L74–L84 渲染 `<StartupGuard />` 时漏传 `onExit={state.closeGuard.exitApp}`**（仅在单测 `rereviewAb5fd0a.test.ts` 中手动传入）。同时 `useHealthBootstrap.ts` L114–L129 对持续 `NETWORK_ERROR` 无限轮询 `connecting`，从不降级为超时/离线提示态。 | `App.tsx`（装配缺漏）、`useHealthBootstrap.ts`（`bootPhase`, `bootAttempt`）、`useCloseGuard.ts`（`exitApp`）。 |
| **F4** | **P1** | **顶栏重复信息、双建单入口与空态文案错位**：图 `01`/`04` 顶栏左侧胶囊显示 `sandbox-repo`，紧邻下拉框再次显示 `sandbox-repo`；8 组控件扁平堆砌，`自动回炉` 紧贴分屏按钮无说明；顶栏 `+ 新建任务` 与看板 `+ 添加` 双入口命名不一；空态文案“点击右上角「+ 新建任务」加 / 入队列。”既指代不准又把“加入”拆行断词。 | `Toolbar.tsx` L70–L106 独立渲染仓库胶囊与 `<select>`；L158–L193 无分组隔断且无 Tooltip；`TaskBoard.tsx` L37–L46 与 L83–L87 重复建单入口且静态引导文案未对齐位置与排版。 | `Toolbar.tsx`、`TaskBoard.tsx`。 |
| **F5** | **P1** | **Diff 审查抽屉缺关键合并决策上下文**：图 `03` 底部 `合并回当前分支` 全屏未标出目标分支名（如 `main`）和总变更量（`2 文件 +17 -0`）；左侧文件列表无选中态、无 `A/M/D/R` 状态角标，无法预警非预期文件（如本机 Hook 生成的 `.codegraph/.gitignore`）；抽屉头缺任务状态与日志告警提示；新增文件左侧旧行号槽留白、`@@` 块头左贴边未对齐代码列；`关闭` 按钮对比度弱于 `刷新` 且无 `Esc` 关闭。 | `types/diff.ts` L23 已解析 `ParsedDiffFile.status`，但 `DiffDrawer.tsx` L37–L50 与 `DiffFileViewer.tsx` L42–L50 均未渲染状态角标；`App.tsx` L218–L222 未向 `DiffDrawer` 传递 `workspace?.branch` 与任务 `status`；`DiffDrawer.tsx` 无键盘 `Escape` 监听、无日志告警检测。 | `App.tsx`（`workspace`, `tasks`）、`DiffDrawer.tsx`、`DiffFileViewer.tsx`、`useWorktreeDiff.ts`。 |
| **F6** | **P1** | **终端空白/死黑/残留上下文状态反馈缺失**：图 `01` 双终端大面积纯黑无待命引导；图 `02` `agent-1` 已显示 `运行中`，但首批 PTY 字符到达前整块画布死黑，无法区分初始化与卡死；图 `04` 任务完成后 `agent-1` 回到 `空闲 / shell` 但画布残留上轮 Codex 日志，缺少上下文说明。 | `useAgentTerminal.ts` L92–L193 仅暴露 `{ containerRef, wsStatus, clearTerminal }`，未向 `TerminalPane.tsx` 暴露 `hasOutput` 或“已收到输出时的任务绑定游标”；`TerminalPane.tsx` 缺少空态待命层、运行等待首批输出层、耗时计时器与残留输出提示条。 | `useAgentTerminal.ts`、`TerminalPane.tsx`。 |
| **F7** | **P1** | **已完成卡片裸露 `ERROR` 摘要与术语分裂**：图 `04` 绿色 `已完成` 卡片摘要区直接高亮半词截断的 `2026-11-28T05:38:30... ERROR codex_login::auth::manager: Failed to refresh toke...`（源数据确认来自 `codex-e2e-result.json` L66），造成成功/失败语义矛盾；图 `02` 同一概念存在 `进行中` / `执行中` / `运行中` 三种叫法，同一入口叫 `审查 Diff / 日志` 与 `Diff / 日志`；筛选 Tab 无数量计数；卡片与对应终端缺联动高亮。 | `TaskBoard.tsx` L48–L70 筛选 Tab 仅纯文本；`TaskCard.tsx` L11–L18 与 `TerminalPane.tsx` L13–L20 状态词表各自硬编码；`TaskCard.tsx` L59–L63 原样渲染 `task.summary_result` 而未区分非致命 stderr 告警。 | `TaskBoard.tsx`、`TaskCard.tsx`、`TerminalPane.tsx`（契约 `TaskSpec.summary_result` 为后端压缩文本）。 |
| **F8** | **P2** | **对比度偏弱、无语义 Token 与无障碍细节缺失**：图 `01` 不可用 `gemini`、`shell` 徽章、`清屏` 按钮、图 `03` 抽屉 `关闭`、图 `05` 轮询 URL 对比度偏暗；全站缺少一致的 `focus-visible` 焦点环、模态框 `Esc` 关闭与 `prefers-reduced-motion` 适配；样式全部硬编码 Tailwind `slate-*` 与 `text-[10px]`/`text-[11px]`。 | `index.css` 仅 16 行，无任何语义 CSS 变量与 `@theme` 字号/色彩 token；各模态框未统一挂接 `Escape` 键盘退回。 | `index.css` 及全部 `components/*.tsx`。 |
| **F9** | **保留** | **已验证表现良好的设计资产（重构中严禁破坏）**：1) 克制底色与 1px 边框秩序；2) 左看板 + 右终端 + 右审查的工作台骨架；3) 顶栏 CLI 绿/灰点与 `● 实时已连` 即时体检；4) 运行态 `强杀` 高对比警示红与底栏 `清理隔离区` / `合并回当前分支` 的安全动作分离；5) `xterm.js` 智能 `Ctrl+C/V`、`FitAddon` 与清晰渲染；6) `StartupGuard` 身份指纹隔离与 `useCloseGuard` 单例关窗守卫。 | — | `useAgentTerminal.ts`、`useCloseGuard.ts`、`snapshotSync.ts`、`useWorkspaceMetadata.ts`。 |

---

## 4. 参考 `stablyai/orca` 前端设计的专项对标与适配边界

本节严格基于对 [`https://github.com/stablyai/orca`](https://github.com/stablyai/orca)（`main` 分支）相关设计规范与渲染层源码的只读核查，结合 Agent Harness 的定位（本地 1–4 槽位 Git Worktree CLI 编排台）与 Owner 新批准的全部功能边界，给出 **6 大核心领域的借鉴、适配与明确不照搬**约束。

### 4.1 设计系统与 UX 原则对标
- **Orca 上游依据**：
  - [`docs/STYLEGUIDE.md`](https://github.com/stablyai/orca/blob/main/docs/STYLEGUIDE.md)
  - [`docs/styleguide/color.md`](https://github.com/stablyai/orca/blob/main/docs/styleguide/color.md)
  - [`docs/styleguide/ux-rules.md`](https://github.com/stablyai/orca/blob/main/docs/styleguide/ux-rules.md)
  - [`src/renderer/src/assets/main.css`](https://github.com/stablyai/orca/blob/main/src/renderer/src/assets/main.css)
- **核心设计原则借鉴**：
  1. **克制中性为壳，色彩仅服务状态与决策**：UI 外框退后（recede and frame），Dark 暖炭黑 / Light 暖纸白各自保持纯粹中性灰阶秩序，色彩只保留给选中焦点环、危险操作、状态提示和 Git 装饰。
  2. **成对语义 Token 与双主题 + 终端联动**：所有表面、边框与文字通过 `--bg-*` / `--border-*` / `--text-*` 成对定义；支持 `:root` / `[data-theme="light"]` 无闪烁切换，同步通过 `ITheme` 驱动 `xterm.js` 配色（不重建 PTY）。
  3. **安静的退回路径（Quiet Back-out Path）**：`Cancel` / `Close` / `Dismiss` 保持 quiet ghost，不与主确认操作争抢注意力；`Esc` 键盘仍始终可用。
  4. **安全操作不可弱化（`SecuritySurface`）**：对应 Agent Harness 的 `ApprovalModal.tsx` 与 `CloseConfirmModal.tsx`，以及 `.env*`/密钥文件预览脱敏阻断，需保留高辨识警示边框与清晰上下文。
  5. **按操作时长分级的反馈节奏**：`0–100ms` 静默、`100ms–1s` 仅禁用、`1–3s` 禁用 + 标签/微动画（固定按钮宽度防抖动）、`3s+` 展示阶段提示。

### 4.2 六大核心领域逐项对比表

| 对标领域 | Orca 参考源码（只读路径） | 值得借鉴的设计机制 | 如何适配 Agent Harness | 明确不适用 / 不照搬（及原因） |
| :--- | :--- | :--- | :--- | :--- |
| **1. 工作区与 Agent 树自由展开** | - [`AppWorkspaceShell.tsx`](https://github.com/stablyai/orca/blob/main/src/renderer/src/app-shell/AppWorkspaceShell.tsx)<br>- [`sidebar/index.tsx`](https://github.com/stablyai/orca/blob/main/src/renderer/src/components/sidebar/index.tsx)<br>- [`SidebarSectionHeader.tsx`](https://github.com/stablyai/orca/blob/main/src/renderer/src/components/sidebar/SidebarSectionHeader.tsx)<br>- `useWorktreeAgentRows.ts` | 1. 左侧栏支持折叠与拖边调宽（`240px–420px`）；<br>2. 工作区 → Agent 子行层级树支持逐级自由展开/折叠，展开态展示分支/Worktree/任务与快捷行动作；<br>3. 顶部工作区切换统一收口，附轻量筛选框。 | 1. 合并顶栏冗余仓库名为单一 `WorkspaceSwitcher`（省出 ~180px）；<br>2. 左侧重构为 `WorkspaceSidebar`：上区 `WorkspaceTree` 展示「当前活跃工作区（默认展开）→ 1–4 个可自由展开/折叠 `AgentTreeRow`」与「最近工作区（默认折叠，空闲时一键热切）」；下区可折叠 `TaskBoard`；<br>3. 顶设轻量快速筛选过滤工作区或 Agent。 | **不照搬多仓库并发后端架构**：保持 `WorkspaceRuntime` 单活跃仓库热切后端模型不变；最近工作区展开或热切仅在后端空闲时允许，避免破坏单一数据库/隔离舱事务边界。 |
| **2. 工作 Agent 原地重命名** | - [`src/renderer/src/components/sidebar/`](https://github.com/stablyai/orca/tree/main/src/renderer/src/components/sidebar)（`WorktreeTitleInlineRename`）<br>- [`ime-composition-keyboard-event.ts`](https://github.com/stablyai/orca/blob/main/src/renderer/src/lib/ime-composition-keyboard-event.ts) | 1. 双击 / `F2` / 右键菜单触发原地输入框（Inline Rename）；<br>2. **CJK IME 组合态守卫**（`isComposing \|\| keyCode === 229` 拦截回车防中文输入法上屏误提交）；<br>3. 标题回退链：`用户自定义名称 > 默认槽位 ID`。 | 1. 新增 `hooks/useAgentAliases.ts`，以当前 `workspace.repo_root` 为键在 `localStorage` 持久化 `Record<agentId, string>`（上限 32 字符，去首尾空白，清空即还原）；<br>2. 新增通用受控组件 `InlineRenameInput.tsx`（含 IME 守卫、`Esc` 取消、失焦提交）；<br>3. 自定义别名在侧栏树、`TerminalPane`、`SlotTabBar`、`TaskCard`、`RightInspectorPanel` 与 `ApprovalModal`（括号附底层 `agent-N`）全站同步。 | **不更改后端 `agent_id` 主键与数据库 Schema**：严禁改动 `AgentSlotState.agent_id`、`policy/check` 与终端 WS 路径，确保零 SQLite 与后端编排风险。 |
| **3. 深/浅/系统三态主题与 `xterm.js` 联动** | - [`main.css`](https://github.com/stablyai/orca/blob/main/src/renderer/src/assets/main.css)（`:root` / `.dark` 变量映射）<br>- 终端 `ITheme` 对比度保障机制 | 1. 语义 CSS 变量在深/浅两套色板间 1:1 对称切换；<br>2. `xterm.js` 终端随应用主题动态更新 `options.theme`（不重启 PTY），并保证 ANSI 对比度。 | 1. `index.css` 完整映射 Dark（暖炭黑 `#0C0A09`）与 Light（暖纸白 `#FAFAF9`）两套 Token，`main.tsx` 首屏同步注入 `data-theme` 防 FOUC；<br>2. 新增 `hooks/useThemePreference.ts`（`dark \| light \| system` + `terminalForceDark` 开关）与 `types/terminalThemes.ts`；<br>3. `useAgentTerminal.ts` 监听解析后主题变化直接更新 `term.options.theme`。 | **不引入系统级自定义主题市场与配色编辑器**：收敛为精确打磨的 Dark / Light 两套官方高可读色板，控制视觉回归面积。 |
| **4. 右侧统一多标签面板与文件预览** | - `src/renderer/src/components/right-sidebar/`（`right-sidebar-panel-content.tsx`）<br>- `useFileExplorerTree.ts` | 1. 右侧单栏收纳「文件树预览 / Diff / 辅助视图」多标签，可随时折叠与左缘调宽；<br>2. 树节点支持上下文查看、一键复制路径、一键把路径插入聚焦终端。 | 1. Phase 4 将独立 `DiffDrawer` 升级为可折叠/调宽（`320px–680px`）的 `RightInspectorPanel`（`文件预览` / `变更 Diff` / `运行日志` 三标签）；<br>2. Phase 5 放开最小只读后端文件接口（`GET /api/workspace/files` 与 `/file`，强制路径防越界与 `.env` 脱敏）；<br>3. `FilePreviewPane.tsx` 实现主仓库↔Worktree 切换、行号、安全纯 React Markdown 渲染、一键复制与插入聚焦终端。 | 1. **禁止线上文件写入/编辑与 Git 暂存操作**：严格保持右侧文件浏览器只读预览定位，防止抢占 CLI Agent 的 Worktree 编辑权；<br>2. **禁止引入 Monaco Editor**（超依赖体积与预算红线），纯文本行号视图已足够轻快。 |
| **5. 标签页与终端分屏保活** | - [`TabBar.tsx`](https://github.com/stablyai/orca/blob/main/src/renderer/src/components/tab-bar/TabBar.tsx) / [`TabGroupPanel.tsx`](https://github.com/stablyai/orca/blob/main/src/renderer/src/components/tab-group/TabGroupPanel.tsx)<br>- [`TerminalWorkbenchContainer.tsx`](https://github.com/stablyai/orca/blob/main/src/renderer/src/components/terminal/workbench/TerminalWorkbenchContainer.tsx) / [`TerminalWorktreeSplitSurface.tsx`](https://github.com/stablyai/orca/blob/main/src/renderer/src/components/terminal/workbench/TerminalWorktreeSplitSurface.tsx) | 1. **隐藏保活不卸载 PTY**：用 `hidden` + `inert` 隐藏非当前视图，确保终端缓冲区与 WS 不断连；<br>2. **单窗格展开/还原**与**聚焦窗格强调**；<br>3. 1px 细分割线 + 宽抓握区。 | 1. 在 `useWorkbenchLayout.ts` 增加 `viewMode: "grid" \| "tabs"`、`expandedAgentId`、`focusedAgentId` 与 `terminalFontSize`（`11–16px`）；<br>2. 所有槽位通过 CSS `hidden` + `inert` 保持 `useAgentTerminal` 常驻挂载，切换后经 `ResizeObserver` + `FitAddon` 自适应；<br>3. 精简 `TerminalPane` 顶栏，在 335px 窄宽下零换行溢出，优先展示自定义别名。 | **不照搬递归二叉树分屏与 `@dnd-kit` 跨组拖拽**：1–4 槽位场景下极易触发 250 行与复杂度超限；**不照搬冷停放快照恢复**。 |
| **6. 任务状态、快捷键与右键菜单** | - [`AgentStateDot.tsx`](https://github.com/stablyai/orca/blob/main/src/renderer/src/components/agent/status/AgentStateDot.tsx) / [`AgentChildRowContent.tsx`](https://github.com/stablyai/orca/blob/main/src/renderer/src/components/agent/status/AgentChildRowContent.tsx)<br>- [`NativeChatTaskList.tsx`](https://github.com/stablyai/orca/blob/main/src/renderer/src/components/native-chat/tools/tasks/NativeChatTaskList.tsx) / [`ListBands.tsx`](https://github.com/stablyai/orca/blob/main/src/renderer/src/components/task-page/ListBands.tsx) | 1. 统一 `StateDot`（形状+颜色+`aria-label`）与 `tabular-nums` 计数；<br>2. 行右键快捷菜单与侧栏/底栏工作区级快捷键（`⌘B`/`⌘J`/`F2`/`Esc`）。 | 1. 新增 `types/statusMeta.ts`（全站唯一状态词表）与 `components/StatusDot.tsx`；`TaskCard` 按 D5 折叠非致命 `ERROR`/`401`；<br>2. 新增 `hooks/useWorkbenchShortcuts.ts`（`Ctrl/Cmd+B` 左栏、`Ctrl/Cmd+J` 右栏、`Ctrl/Cmd+Shift+L` 主题、`F2` 重命名、`Esc` 收起）与 `components/AgentContextMenu.tsx`（聚焦/重命名/还原/文件/Diff/启停）。 | **不照搬外部 Issue 同步与复杂消息通知管线**：本地 `BlackboardDB` 队列与 `ApprovalModal` 足够直接；所有快捷键需自动跳过表单输入框与激活终端焦点（除全局面板快捷键外）。 |

---

## 5. 重构范围与优先级总表

### 5.1 范围边界（In-Scope / Out-of-Scope）
- **In-Scope**：
  - **Phase 0–4（纯前端）**：`frontend/src/` 四层代码重组与重构、`frontend/tests/` 单元测试补齐、隔离评审目录 `run_smoke_and_capture.py` 扩展（多状态截图基线重拍）。
  - **Phase 5（最小只读后端文件接口 + 右侧文件预览集成）**：仅新增 `backend/core/workspace_files.py`、`backend/tests/test_workspace_files.py`，并在 `backend/models/requests.py` 与 `backend/api/routes_workspace.py` 注册 `/api/workspace/files` 及 `/api/workspace/file`（同步扩展前端 `apiClient.ts`、`types/requests.ts`、`hooks/`、`components/`）。
- **Out-of-Scope**：严禁修改 `src-tauri/src/` Rust 代码与 Tauri WebView 权限；严禁修改 `backend/db/blackboard.py` SQLite 表结构；严禁扩展 `/ws/events` 六事件协议或 `orchestrator.py` 核心抢单模型；严禁改造为多仓库并发执行架构；严禁新增 `frontend/package.json` 第三方依赖（图标、Markdown 安全预览、右键菜单与快捷键均零新增包纯原生实现）；严禁突破 250 行 / 5 参数 / 5 公开方法 / 认知复杂度 `<= 12` 预算。

### 5.2 优先级总表（P0 / P1 / P2）

| 优先级 | 对应缺陷 / 新增需求 | 核心改进目标 | 主要涉及模块（重构提议） |
| :---: | :---: | :--- | :--- |
| **P0** | **F3** | 修复 `StartupGuard.onExit` 漏传缺陷，补齐离线超时故障分层与退出通道 | `App.tsx`、`useHealthBootstrap.ts`、`StartupGuard.tsx` |
| **P0** | **F2** | 统一预设作用域认知，并在收到活跃槽位事件时同步权威 `orchestrator_running` | `useHarnessState.ts`、`Toolbar.tsx`、`TerminalPane.tsx`、`useWorkbenchLayout.ts` |
| **P0** | **F1** | 解决 `1024×680` 窄窗挤压与运行态终端顶栏溢出（可折叠/调宽侧栏 + 窗格展开/标签保活 + 字号调节） | `WorkspaceSidebar.tsx`、`TaskBoard.tsx`、`TerminalWorkspace.tsx`、`SlotTabBar.tsx`、`TerminalPane.tsx` |
| **P1** | **F4** | 顶栏去冗余分区（合并工作区切换器、统一建单入口、修正空态文案与断词、加回炉说明） | `Toolbar.tsx`、`WorkspaceSwitcher.tsx`、`RunControlGroup.tsx`、`TaskBoard.tsx` |
| **P1** | **R1 / R2 / R5** | 左侧「工作区与 Agent 树」自由展开/折叠 + 工作 Agent 原地重命名（CJK IME 守卫 + 按仓持久化）+ Agent 右键菜单与全局快捷键 | `WorkspaceSidebar.tsx`、`WorkspaceTree.tsx`、`AgentTreeRow.tsx`、`InlineRenameInput.tsx`、`AgentContextMenu.tsx`、`useAgentAliases.ts`、`useWorkbenchShortcuts.ts` |
| **P1** | **R3** | 深色 / 浅色 / 跟随系统三态主题切换（无闪烁）+ `xterm.js` 动态配色联动（附「终端始终保持深色」开关） | `index.css`、`main.tsx`、`useThemePreference.ts`、`terminalThemes.ts`、`useAgentTerminal.ts` |
| **P1** | **F5 / R4** | 右侧升级为可折叠/调宽统一多标签检视面板（文件预览 / 变更 Diff / 运行日志），补全分支/状态/告警/`A/M/D/R` 上下文，并支持只读工作区与隔离区文件树预览及一键插路径入终端 | `RightInspectorPanel.tsx`、`DiffFileSidebar.tsx`、`DiffFileViewer.tsx`、`WorkspaceFileTree.tsx`、`FilePreviewPane.tsx`、`useWorkspaceFiles.ts`、`backend/core/workspace_files.py` |
| **P1** | **F6** | 终端空白待命引导、运行首批输出前等待叠加层 + 耗时计时、结束残留上下文提示条 | `useAgentTerminal.ts`、`TerminalPane.tsx`、`TerminalEmptyOverlay.tsx` |
| **P1** | **F7** | 全站状态与动作术语归一化、筛选 Tab 实时计数、完成态非致命 `ERROR` 摘要分层、卡片↔终端联动高亮 | `types/statusMeta.ts`、`components/StatusDot.tsx`、`TaskBoard.tsx`、`TaskCard.tsx` |
| **P2** | **F8** | 对比度提升、`focus-visible` 焦点环、弹窗 `Esc` 收口、`prefers-reduced-motion` | `index.css`、全部模态框组件 |

---

## 6. 分阶段实施路线、模块拆分蓝图与依赖关系

### 6.0 权威设计资产（Figma v2 基准 + `/frontend-design` 交互原型）
- **视觉设计总览与渲染预览**：[FIGMA_DESIGN_REVIEW.md](../design/FIGMA_DESIGN_REVIEW.md)（汇总 Figma v2 `01`–`04` 暗色基线图与 `/frontend-design` `05`–`07` 双主题与文件预览增补渲染图）
- **可直接交互浏览的高保真前端原型（D1 修订 + D2–D8 全量交互）**：[workbench-v2-interactive.html](../design/prototype/workbench-v2-interactive.html)（支持 Dark/Light/System 三态切换、终端暗底开关、工作区与 Agent 自由展开、双击/`F2`/IME 防误触原地重命名、右键菜单与右侧文件/Diff/日志三标签联动；已完成 Playwright 交互验证与独立视觉质检 `3/3 PASS`）
- **Figma 在线设计系统与已有高保真画板**：
  - 设计系统、Dark Variables 与 Component Set（`Page 1`）：https://www.figma.com/design/nSaVd5docRSQyuTNVefRz7?node-id=0-1
  - `01 · 主工作台宽屏运行态 (1440×900)`：https://www.figma.com/design/nSaVd5docRSQyuTNVefRz7?node-id=12-46
  - `02 · 最小窗口槽位标签页模式 (1024×680)`：https://www.figma.com/design/nSaVd5docRSQyuTNVefRz7?node-id=12-240
  - `03 · Diff 审查抽屉升级态 (1440×900)`：https://www.figma.com/design/nSaVd5docRSQyuTNVefRz7?node-id=13-46
  - `04 · StartupGuard 离线降级页 (1440×900)`：https://www.figma.com/design/nSaVd5docRSQyuTNVefRz7?node-id=13-169
  - `05`–`07` 增量状态（Light 主题、工作区-Agent 树展开、重命名/右键菜单与右侧 `.env`/代码/Markdown 文件预览）：已通过上述 `/frontend-design` 交互原型与 [prototype-renders/05-workspace-tree-file-preview-dark-1440x900.png](../design/prototype-renders/05-workspace-tree-file-preview-dark-1440x900.png) 补全视觉定稿（Figma 侧因 Starter 配额暂缓同步）。
- **早期信息架构 SVG 线框存档**（仅保留作布局结构对照，视觉样式以 Figma v2 与双主题规范为准）：
  - [01-desktop-workbench-1440x900.svg](../design/wireframes/01-desktop-workbench-1440x900.svg) · [02-narrow-1024x680-tabs-mode.svg](../design/wireframes/02-narrow-1024x680-tabs-mode.svg) · [03-diff-drawer-1440x900.svg](../design/wireframes/03-diff-drawer-1440x900.svg) · [04-startup-guard-offline-1440x900.svg](../design/wireframes/04-startup-guard-offline-1440x900.svg)

```mermaid
flowchart LR
    P0["Phase 0: 止血修复与预算减压<br/>(App/State/Diff 拆分 & onExit)"] --> P1["Phase 1: Dark/Light/System Token、<br/>终端色板、状态原语 & StartupGuard"]
    P1 --> P2["Phase 2: 顶栏、工作区-Agent 树自由展开、<br/>原地重命名、右键菜单 & 任务队列"]
    P1 --> P3["Phase 3: 终端工作区升级<br/>(保活展开/窄屏标签/动态主题/写入句柄)"]
    P2 --> P3
    P2 --> P4["Phase 4: 右侧统一检视面板<br/>(可调宽/折叠、Diff/日志 & 全局快捷键)"]
    P3 --> P4
    P4 --> P5["Phase 5: 只读工作区文件 API<br/>& 右侧文件树/安全预览/插入终端"]
```

> 所有新增文件严格限定于 `frontend/src/{types,services,hooks,components}/` 及 Phase 5 指定的 `backend/` 文件，单文件目标 **`<= 200` 行**（硬红线 `<= 250` 行），单函数参数 **`<= 5` 个**，Biome 认知复杂度 **`<= 12`**。

### Phase 0：止血修复与代码预算减压（零视觉变动，先拆再改）
- **前置依赖**：无。
- **具体工作**：
  1. **紧急缺陷止血**：在 `App.tsx` 为 `<StartupGuard />` 补传 `onExit={state.closeGuard.exitApp}`（修复 F3）；在 `useHarnessState.ts` 中，当 `agent_status` 出现 `RUNNING`/`WAITING_APPROVAL`/`VERIFYING` 且本地 `orchestratorRunningRef.current === false` 时触发节流 `syncAgentSnapshot()`（**落地 D3 方案 A**：纯前端对账现有 `GET /api/agents`，零后端改动，解决 F2）。
  2. **预算减压拆分（确保核心文件降到 170 行以下）**：
     - `App.tsx`（242 行）→ 拆出 `components/WorkbenchShell.tsx`（<= 150 行，承载左/中/右三栏壳层、错误横幅与 Modal 装配）与 `hooks/useWorkbenchSessionPrefs.ts`（<= 100 行，管理 `selectedPreset`、`customCmd`、`paneCount`、`autoFix`、`focusedAgentId`），`App.tsx` 瘦身至 ~120 行；
     - `useHarnessState.ts`（249 行）→ 将 `refreshAll` 与 `syncAgentSnapshot` 的异步协同提炼至 `hooks/useHarnessSync.ts`（<= 130 行），`useHarnessState.ts` 瘦身至 ~165 行；
     - `useWorktreeDiff.ts`（241 行）→ 将 `mergeWorktree`/`removeWorktree` 变更提交逻辑抽离至 `hooks/useWorktreeMutations.ts`（<= 100 行），`useWorktreeDiff.ts` 瘦身至 ~165 行。
- **阶段验收**：`uv run --project backend python scripts/verify.py` 全绿；既有 30 项 Vitest 全通过；新增 `startupGuardWiring.test.ts` 与 `orchestratorSync.test.ts`。

### Phase 1：Dark/Light/System 双主题 Token、终端配色表、状态原语与 `StartupGuard` 升级
- **前置依赖**：Phase 0。
- **具体工作**：
  1. **建立双主题 `frontend/src/index.css`（<= 160 行，落地修订后 D1）**：
     - 完整成对定义 Dark（暖炭黑 `#0C0A09`/`#110F0E`/`#131110`/`#171513`/`#201D1A`/`#090807`）与 Light（暖纸白 `#FAFAF9`/`#F5F5F4`/`#FFFFFF`/`#FCFBF9`，主文字 `#1C1917`，发丝线 `#E7E5E4`，高对比按钮 `#1C1917`）语义 Token，具体色值见 `FIGMA_DESIGN_REVIEW.md` 第 1.1 节；
     - 在 `@theme` 声明 `text-2xs`（11px）与 `text-3xs`（10px），统一双主题滚动条与 `@media (prefers-reduced-motion: reduce)`。
  2. **新增主题偏好与 `xterm.js` 色板模块**：
     - `types/terminalThemes.ts`（<= 85 行）：定义 `WARM_DARK_XTERM_THEME`（`#090807`）与 `WARM_LIGHT_XTERM_THEME`（`#FCFBF9`）完整 16 色 ANSI `ITheme`；
     - `hooks/useThemePreference.ts`（<= 115 行）：持久化 `themeMode: "dark" | "light" | "system"` 与 `terminalForceDark: boolean` 至 `localStorage`，监听 `matchMedia("(prefers-color-scheme: dark)")`，同步更新 `document.documentElement.dataset.theme` 与 `colorScheme`；并在 `main.tsx` 调用首屏同步初始化函数防止白屏/黑屏闪屏（FOUC）。
  3. **统一状态词表、无障碍图元与内联图标集（D4）**：
     - `types/statusMeta.ts`（<= 120 行）、`components/StatusDot.tsx`（<= 85 行）、`components/Icons.tsx`（<= 150 行，补全太阳/月亮/显示器主题图标、文件树文件夹/文件/锁图标、插路径入终端图标、折叠/重命名铅笔图标）。
  4. **重构 `StartupGuard.tsx`（<= 140 行）与 `useHealthBootstrap.ts`（<= 180 行），完成模态框 `Esc` 与 quiet ghost 统一收口**（`ApprovalModal.tsx` 保持显式安全决策且显示 Agent 别名 + `(agent-N)`）。
- **阶段验收**：`verify.py` 全绿；测试覆盖 Dark/Light/System 切换及 `StartupGuard`。

### Phase 2：顶栏重构、可自由展开工作区/Agent 树、Agent 原地重命名与右键菜单
- **前置依赖**：Phase 1。
- **具体工作**：
  1. **顶栏拆分与主题控制入口（解决 F2/F4/R3）**：
     - `components/WorkspaceSwitcher.tsx`（<= 140 行）：合并胶囊、下拉框与浏览弹窗入口；
     - `components/RunControlGroup.tsx`（<= 150 行）：承载 CLI 预设、自动回炉说明 Tooltip、分屏切换与 `全部启动 / 停止 (active/total)`；
     - `Toolbar.tsx`（<= 145 行）：左/中/右三区布局，右侧集成「深色 / 浅色 / 系统」三态主题切换器（含右键/弹出项「终端始终深色」开关）、左右侧栏折叠开关与连接绿点。
  2. **工作 Agent 重命名能力（D7 / R1）**：
     - 新增 `hooks/useAgentAliases.ts`（<= 100 行）：按 `workspace.repo_root` 维度在 `localStorage` 持久化 `Record<agentId, string>`，实现校验/截断（`<= 32` 字）、清空即恢复及辅助解析函数 `resolveAgentDisplayName(agentId, aliases)`；
     - 新增 `components/InlineRenameInput.tsx`（<= 95 行）：封装受控输入、自动全选、`Escape` 撤销、失焦确认，以及严格对标 Orca 的 **CJK IME 组合守卫**（`e.nativeEvent.isComposing || e.keyCode === 229` 忽略 `Enter`）。
  3. **重构左侧栏为 `WorkspaceSidebar.tsx`（D7 / R2 / R5）**：
     - 新增 `hooks/useLayoutPreferences.ts`（<= 110 行）：持久化 `sidebarOpen`、`sidebarWidth`（`240px–420px`）、`rightPanelOpen`、`rightPanelWidth`（`320px–680px`）、`activeInspectorTab`、`expandedWorkspaceTree`、`expandedAgentIds`、`viewMode` 与 `terminalFontSize`；
     - 新增 `components/WorkspaceSidebar.tsx`（<= 130 行）：容纳右缘 1px 拖拽调宽手柄、工作区/Agent 快速筛选框，以及上下两个可自由折叠区块（上：「工作区与 Agent 树」，下：「任务队列」）；
     - 新增 `components/WorkspaceTree.tsx`（<= 145 行）、`components/AgentTreeRow.tsx`（<= 140 行）与 `components/AgentContextMenu.tsx`（<= 135 行）：
       - 活跃工作区默认展开，点击箭头自由折叠；下方列示最近工作区（默认折叠，空闲时一键热切，活跃时禁用并提示原因）；
       - 每个 Agent 行支持点击左侧箭头**自由展开/折叠详情子区**（Worktree 分支、当前任务标题、耗时、行内快捷入口：聚焦终端 / 浏览隔离区文件 / Diff / 启停）；支持**双击或 `F2` 原地重命名**；支持右键（或 `···` 按钮）弹出 `AgentContextMenu`（聚焦终端、重命名、恢复默认名、浏览隔离区文件、审查 Diff/日志、启动/强杀）；
     - 重构 `TaskBoard.tsx`（<= 150 行）与 `TaskCard.tsx`（<= 150 行）：实时 `tabular-nums` 计数、修复空态文案断词、展示任务归属 Agent 的最新自定义别名、按 D5 折叠非致命 `ERROR`/`401` 并支持点击聚焦对应终端。
- **阶段验收**：`verify.py` 全绿；运行 `agentRenameAndSidebarTree.test.ts` 验证 CJK IME `isComposing` 拦截、按工作区隔离存储、树自由展开与右键菜单。

### Phase 3：终端分屏工作区升级（保活展开、动态双主题、别名同步与外部文本写入句柄）
- **前置依赖**：Phase 1、Phase 2。
- **具体工作**：
  1. **扩展 `hooks/useWorkbenchLayout.ts`（<= 150 行）与新增终端工作区容器（D2）**：
     - 新增 `components/TerminalWorkspace.tsx`（<= 145 行）与 `components/SlotTabBar.tsx`（<= 100 行）：宽屏 1–4 网格 + 任意窗格展开/还原；窄屏自动或手动切为 `SlotTabBar`；所有隐藏槽位严格通过 CSS `hidden` + `inert` 保留 `useAgentTerminal` 与 WS 存活；`SlotTabBar` 与窗格头栏均优先展示自定义 Agent 别名并在副文字标出 `agent-N`。
  2. **升级 `useAgentTerminal.ts`（<= 230 行）、`TerminalPane.tsx`（<= 165 行）与 `TerminalEmptyOverlay.tsx`（<= 95 行）**：
     - `useAgentTerminal.ts` 接收动态 `xtermTheme: ITheme` 与 `fontSize`（`11–16px`），变化时仅就地更新 `term.options` 与 `fitAndSend(true)`，绝不重连 WS；维护 `hasOutput` 与 `lastRunTaskId`；向工作区父级注册 `writeToAgentTerminal(agentId, text)` 回调句柄，供 Phase 5 右侧文件预览“插入路径到聚焦终端”直接发送输入帧；
     - 实现空态待命引导、运行态未出首字前的等待叠加层 + 秒表计时、残留输出提示条，以及 335px 窄宽下零折行溢出头栏。
- **阶段验收**：`verify.py` 全绿；通过 `terminalWorkspaceKeepAlive.test.ts` 与 `themePreferenceAndXterm.test.ts`。

### Phase 4：右侧统一检视面板骨架（Diff / 日志上下文升级）与全局快捷键
- **前置依赖**：Phase 2、Phase 3。
- **具体工作**：
  1. **将独立 `DiffDrawer.tsx` 升级为 Orca 式 `RightInspectorPanel.tsx`（<= 175 行，D6 前置骨架）**：
     - 挂载于 `WorkbenchShell.tsx` 右侧（替代原覆层抽屉或宽屏三栏并列 / 窄屏抽屉自适应），支持折叠开关与左缘 1px 拖拽调宽（`320px–680px`）；
     - 顶部三标签结构：`文件预览`（Phase 4 显示“将在只读接口就绪后激活”或直通工作区切换，Phase 5 正式接管） | `变更 Diff` | `运行日志`（含非致命错误红/琥珀提示点），并带目标源选择器（当前查看任务/Agent Worktree 或主仓库）；
     - `DiffFileSidebar.tsx`（<= 110 行）展示 `A/M/D/R` 角标、`+N/-M` 与选中高亮；`DiffFileViewer.tsx`（<= 145 行）优化行号/块头对齐、折叠与复制路径；底栏标清 `将合并至当前分支：${targetBranch ?? "HEAD"}（${files.length} 文件，+${totalAdd} -${totalDel}）`。
  2. **全局快捷键 `hooks/useWorkbenchShortcuts.ts`（<= 110 行，D8）**：
     - 统一监听 `Ctrl/Cmd + B`（左栏）、`Ctrl/Cmd + J`（右栏）、`Ctrl/Cmd + Shift + L`（Dark/Light 主题轮换）、`F2`（当焦点处于侧栏选中 Agent 且非编辑态/非终端输入态时激活重命名）、`Esc`（逐级关闭右键菜单/取消重命名/关闭非安全弹窗/收起右栏）。
- **阶段验收**：`verify.py` 全绿；运行 `diffDrawerContext.test.ts` 验证分支、角标、统计与快捷键回调。

### Phase 5：最小只读工作区文件接口与右侧「文件预览」标签页全量落地
- **前置依赖**：Phase 4。
- **具体工作**：
  1. **后端最小只读安全接口（严格符合 `backend/` 四层架构与 250 行预算）**：
     - `backend/models/requests.py`：增补不可变只读模型 `WorkspaceFileEntry`、`WorkspaceFilesResponse`、`WorkspaceFilePreviewResponse`（控制在 250 行内，必要时拆 `models/files.py` 并在 `requests.py` 导出）；
     - 新增 `backend/core/workspace_files.py`（<= 200 行，纯只读异步包装）：
       - 解析基准根目录：未传 `worktree_id` 取当前主仓库 `repo_root`；传入 `worktree_id` 则通过 `WorktreeManager` 校验并定位该隔离区根路径；
       - 严格规范化相对路径，拒绝 `..`、绝对路径或 `resolve()` 后逃逸基准目录的 symlink（返 `403/400`）；
       - 目录列表过滤与标记：隐藏/折叠 `.git`、`node_modules`、`.harness`，标出敏感文件名（`.env`、`.env.*`、`*.pem`、`*.key`、`id_rsa*`）；
       - 文件预览安全拦截：命中敏感匹配规则不返回明文内容，返 `redacted: true`；探测空字节（`\x00`）或 UTF-8 解码失败返 `is_binary: true`；文本上限 `256 KB` / `2000` 行，超出设 `truncated: true`；
     - `backend/api/routes_workspace.py`：新增 `GET /api/workspace/files` 与 `GET /api/workspace/file`（受 `verify_client_header` 保护）；
     - 新增 `backend/tests/test_workspace_files.py`：全覆盖路径穿越、symlink 逃逸、`.env` 脱敏、二进制拦截、超大文件截断与 `worktree_id` 切换。
  2. **前端右侧文件树与只读预览实现**：
     - `types/requests.ts`（<= 230 行）与 `services/apiClient.ts`（<= 235 行，可拆分 `apiFilesClient.ts` 保持余量）：新增 `listWorkspaceFiles` 与 `readWorkspaceFile` 及 Zod 校验；
     - 新增 `hooks/useWorkspaceFiles.ts`（<= 160 行）：管理当前目标源（主仓库 ↔ `agent-N` Worktree）、已展开目录树缓存、当前选中文件预览态、`loading/error` 与工作区切换重置；
     - 新增 `components/WorkspaceFileTree.tsx`（<= 145 行）：懒加载文件夹展开、筛选与敏感文件锁图标提示；
     - 新增 `components/FilePreviewPane.tsx`（<= 185 行）与轻量纯函数 Markdown 块解析器 `types/markdownPreview.ts`（<= 120 行，严禁 `dangerouslySetInnerHTML`，零新增依赖）：实现等宽代码+行号显示、`.md` 原文/排版预览切换、敏感/二进制/截断横幅、**「复制路径」**与**「插入路径到聚焦终端」**按钮（通过 `writeToAgentTerminal` 向当前聚焦槽位输入相对路径）。
- **阶段验收**：全栈 `uv run --project backend python scripts/verify.py` 返回退出码 `0`；后端 `test_workspace_files.py` 与前端 `workspaceFilePreviewAndShortcuts.test.ts` 全绿；重拍 11 张视觉基线图进入人工验收。

---

## 7. 测试与视觉验收标准

### 7.1 自动化工程门禁（每阶段结束必跑）
每一 Phase 完成后必须运行统一门禁，全部返回退出码 `0`：
```bash
uv run --project backend python scripts/verify.py
```
核验内容包含：Python & TS/TSX 单文件 `<= 250` 行、AST 参数 `<= 5`、公开方法 `<= 5`、`test_architecture_fe_rust.py` 四层边界、`ruff`、`pyright`、`pytest`、`tsc`（app + tests）、`biome check`（认知复杂度 `<= 12`）、`vitest`、`vite build`、`cargo check`。

### 7.2 新增前后端单元测试矩阵
1. **`frontend/tests/startupGuardWiring.test.ts`**（Phase 0/1）：验证 `App` 在故障阶段正确向 `StartupGuard` 传递 `onExit`；验证连续 `NETWORK_ERROR` 达到阈值后提示降级而不阻断后台重试。
2. **`frontend/tests/orchestratorSync.test.ts`**（Phase 0）：按 D3 方案 A 验证外部触发编排后，前端节流调用 `GET /api/agents` 同步 `orchestratorRunning`。
3. **`frontend/tests/themePreferenceAndXterm.test.ts`**（Phase 1/3）：验证 `dark`/`light`/`system` 切换、`data-theme` 写入、`matchMedia` 响应及 `xterm` `options.theme` 更新（含 `terminalForceDark` 覆盖且不销毁重建终端实例）。
4. **`frontend/tests/agentRenameAndSidebarTree.test.ts`**（Phase 2）：验证工作区与 Agent 树逐级自由展开/折叠、按 `repo_root` 隔离持久化别名、**CJK IME `isComposing`/`keyCode=229` 防误触**、`F2`/清空还原、右键菜单交互与快速筛选。
5. **`frontend/tests/terminalWorkspaceKeepAlive.test.ts`**（Phase 3）：验证窗格展开/还原与 `grid`/`tabs` 切换时不触发 `ws.dispose()`；验证字号调整触发 `fit`。
6. **`frontend/tests/statusAndCard.test.ts`**（Phase 1/2）：验证 `statusMeta.ts` 全枚举覆盖、D5 非致命 `ERROR`/`401` stderr 折叠与 `Icons.tsx` 渲染。
7. **`frontend/tests/diffDrawerContext.test.ts`**（Phase 4）：验证 `RightInspectorPanel` 渲染目标分支名、`A/M/D/R` 状态角标、文件选中态、总变更统计与左缘拖拽/折叠。
8. **`frontend/tests/workspaceFilePreviewAndShortcuts.test.ts`**（Phase 4/5）：验证 `Ctrl/Cmd+B/J`、`Ctrl/Cmd+Shift+L`、`F2`、`Esc` 作用域守卫，以及文件预览 `.env` 脱敏提示、Markdown 切换与“插入路径到聚焦终端”精确调用 `sendTerminalInput`。
9. **`backend/tests/test_workspace_files.py`**（Phase 5）：验证只读文件树与文件内容端点在目录遍历、`..` 路径穿越、symlink 逃逸、`.env`/私钥脱敏、二进制空字节、256KB 截断及 `worktree_id` 隔离区切换下的安全与准确性。

### 7.3 视觉基线重拍与人工验收闭环（`visual-aesthetics` 标准）
复用并扩展 `E:/item-review/myAgent-7807b14-review/manual-boundary/run_smoke_and_capture.py` 与独立批注工作台 `workbench_server.py`，补齐以下 **11 张必拍状态截图**：

| 序号 | 建议截图标识 | 视口 | 验收核对重点 |
| :---: | :--- | :---: | :--- |
| 1 | `01-overview-1440x900` | `1440×900` | Dark 暖炭黑三段顶栏无重复仓库名、左栏树默认态、看板空态无断词、空闲终端带待命引导 |
| 2 | `02-running-init-1440x900` | `1440×900` | 运行刚启动未出首字节：展示“等待首批输出”叠加层 + 秒表耗时，顶栏同步呈运行态 |
| 3 | `03-running-active-1440x900` | `1440×900` | 运行输出中：统一状态徽标/词表、筛选 Tab 实时计数、卡片与终端联动高亮 |
| 4 | `04-diff-drawer-1440x900` | `1440×900` | `RightInspectorPanel` 变更 Diff 标签：状态与统计、文件 `A/M/D/R` 与选中态、底栏目标分支名 |
| 5 | `05-narrow-1024x680-running` | `1024×680` | **窄窗运行态验真**：顶栏紧凑、左/右栏可收起、运行态终端顶栏零折行溢出、单屏展开/标签保活模式 |
| 6 | `06-narrow-1024x680-diff` | `1024×680` | 最小窗口下打开右侧面板仍可流畅浏览文件清单与 Diff 内容 |
| 7 | `07-startup-guard-offline-1440x900` | `1440×900` | 离线超时降级提示、高对比探测 URL、诊断复制按钮与「退出应用」按钮可见可达 |
| 8 | `08-approval-modal-1440x900` | `1440×900` | 高危操作审批弹窗：`security` 警示层级、命令块可读、Agent 别名 + `(agent-N)` 显示与边界清晰 |
| 9 | `09-workspace-tree-rename-context-1440x900` | `1440×900` | 左侧工作区→Agent 自由展开详情、Agent 原地重命名态与右键上下文菜单全对齐不裁切 |
| 10 | `10-right-file-preview-dark-1440x900` | `1440×900` | Dark 模式下右侧「文件预览」：主仓库/Worktree 切换、懒加载目录树、`.env` 锁保护、行号与“插入终端” |
| 11 | `11-light-theme-workbench-1440x900` | `1440×900` | **Light 暖纸白完整主题**：三栏配色对比度、深炭黑胶囊主按钮、浅色 `xterm` 画布可读性及无过曝阴影 |

- **视觉评审准入条件**：按 `visual-aesthetics` 五步法逐张产出可观察证据；Playwright 要求 `console_errors = []`、`page_errors = []`。
- **人工视觉签收门禁**：必须通过独立视觉批注工作台（`workbench_server.py`）由 Owner 亲自检视全量新截图，并在 `visual/annotations/latest.json` 落盘 `reviewer` 非空且 `overall = "accepted"`，才算完成视觉验收。

---

## 8. 回滚点与风险控制

1. **阶段原子提交与局部回滚点**：
   - 严格按 `Phase 0 → Phase 1 → Phase 2 → Phase 3 → Phase 4 → Phase 5` 推进，每个 Phase 末尾运行 `verify.py` 通过后做独立提交（建议前缀 `refactor(fe): phase-N ...` / `feat(inspector): phase-5 ...`）。
   - Phase 0–4 保持纯前端可逐阶段 `git revert`；Phase 5 作为唯一触及只读后端文件端点的独立阶段置于最末，可整体独立回滚而不影响 Phase 0–4 所有前端体验升级。
2. **核心技术风险与对策**：
   - **风险 A：终端切换/展开/切换浅色主题触发 `xterm` 清空或 WS 重连** → 强制使用 `hidden` + `inert` 保留节点挂载，`useThemePreference` 仅修改 `term.options.theme`，配合 Vitest 断言 `socket.dispose` 零触发。
   - **风险 B：单文件超 250 行、Props > 5 或新增顶层目录触发门禁失败** → 组件接收单一只读 Props 对象，Phase 0 先拆分触顶文件，全部新增模块严格放在 `types/services/hooks/components` 四目录内。
   - **风险 C：只读工作区文件接口遭遇路径穿越、`..` 或 `.env` 密钥泄露（Phase 5）** → `workspace_files.py` 使用 `Path.resolve().is_relative_to(base_root)` 双重校验，拒绝 symlink 跳出根目录，对 `.env*`/`*.pem`/`*.key` 强制返回 `redacted: true`（内容 `None`），并附带专门的 `test_workspace_files.py` 负向安全测试。
   - **风险 D：中文输入法下按 Enter 重命名 Agent 误触发提交或与终端按键冲突** → `InlineRenameInput.tsx` 检查 `isComposing || keyCode === 229`；`useWorkbenchShortcuts.ts` 对 `F2` 严格限定在焦点位于侧栏行且 `INPUT`/`TEXTAREA`/`.xterm` 之外才触发。
   - **风险 E：破环既有关窗守卫与快照防乱序时序** → 禁止重写 `snapshotSync.ts`、`useWorkspaceMetadata.ts` 与 `useCloseGuard.ts` 状态机核心，保持既有生命周期回归全绿。

---

## 9. 已确认的架构与设计决策记录（Owner Approved: D1 修订 + D2–D8）

Owner 已于 **`2026-11-28`** 正式确认以下全部 8 项关键决策，决策基线已锁定：

| 决策项 | 涉及问题 | 最终拍板结论 | 对工程范围与契约的影响 |
| :--- | :--- | :---: | :--- |
| **D1（修订）：主题范围与终端联动** | 仅深色还是双主题 + `xterm` 如何处理？ | ✅ **深色 / 浅色 / 跟随系统三态切换 + `xterm.js` 联动（含「终端始终保持深色」偏好开关）** | 在 `index.css` 落地 Dark（暖炭黑）与 Light（暖纸白）成对 Token，防 FOUC，拓展至 11 张视觉验收基线。 |
| **D2：窄屏（`1024×680`）多终端交互** | 最小窗口下如何保证 2–4 个 CLI 终端可读且顶栏不溢出？ | ✅ **已批准（方案 A）**：可折叠/调宽侧栏 + 窗格展开/还原 + 窄屏「槽位标签页（`hidden+inert` 保活）」 | 纯前端改造，零 WS 断连。 |
| **D3：外部编排运行态同步（F2）** | 外部调 `/api/orchestrator/start` 后顶栏如何同步运行态？ | ✅ **已批准（方案 A）**：收到活跃 `agent_status` 且本地 `false` 时节流对账现有 `GET /api/agents` | 零修改后端 WS 6 事件协议。 |
| **D4：图标与 Markdown 依赖选型** | 图标与文件预览是否引入外部 npm 包？ | ✅ **已批准（方案 A）**：零新增 npm 依赖，内联 SVG（`Icons.tsx`）与纯前端轻量 Markdown 块解析 | `package.json` / `pnpm-lock.yaml` 保持零变更。 |
| **D5：已完成卡片非致命 `ERROR` 摘要** | `COMPLETED` 摘要混入 `401`/stderr 时如何降噪？ | ✅ **已批准（方案 A）**：纯前端 `TaskCard.tsx` 启发式折叠为琥珀色告警条 | 冻结 `TaskSpec` 与 `compressor.py`。 |
| **D6（新增）：右侧统一检视面板与文件预览** | 原 `DiffDrawer` 与工作区全量文件浏览如何实现？ | ✅ **放开最小只读后端文件接口（`/api/workspace/files` 与 `/file`）+ 右侧升级为 Orca 式可折叠/调宽统一多标签面板（文件预览 / 变更 Diff / 运行日志）+ 主仓/Worktree 切换 + 复制与插入聚焦终端** | 仅在 Phase 5 新增只读后端模块与安全测试；仍零 SQLite/WS/Rust 变更。 |
| **D7（新增）：工作区/Agent 树展开与重命名** | 如何结合单活跃仓库模型支持工作区与 Agent 自由展开及重命名？ | ✅ **保持单活跃仓库热切后端；左侧展平「活跃工作区→可自由展开 Agent 树 + 可折叠最近工作区 + 任务队列」；Agent 重命名以 `repo_root` 为键存前端 `localStorage`（双击/`F2`/IME 防误触/一键还原）** | 零后端编排风险，全站 UI 一致显示别名并保留底层 `agent-N` 安全识别。 |
| **D8（新增）：Orca 快捷键与右键菜单** | 是否引入高频键盘与菜单快捷入口？ | ✅ **全部采纳**：全局 `Ctrl/Cmd+B`（左栏）、`Ctrl/Cmd+J`（右栏）、`Ctrl/Cmd+Shift+L`（主题）、`F2`（重命名）、`Esc`（收起），以及侧栏 Agent 右键菜单 | 纯前端交互钩子，提升多 Agent 高频操作效率。 |

---

## 10. 参考资料与核验索引

### 10.1 本地项目与证据文件
- 产品仓库基线：`E:/item/myAgent`（`main @ 7807b14d6aff134e7fbcb70720ca2a150968cf83`）
- 关联原全链路实施计划：[IMPLEMENTATION_PLAN.md](./IMPLEMENTATION_PLAN.md)（Milestone 0–4 历史交付基线）
- 工程规范与架构门禁：
  - [AGENTS.md](../../AGENTS.md)
  - [CLEAN_CODE.md](../specs/CLEAN_CODE.md)
  - [SPEC.md](../specs/SPEC.md)
  - [FIGMA_DESIGN_REVIEW.md](../design/FIGMA_DESIGN_REVIEW.md)
  - [scripts/verify.py](../../scripts/verify.py)
  - [scripts/check_ts_budgets.mjs](../../scripts/check_ts_budgets.mjs)
  - [backend/tests/test_architecture.py](../../backend/tests/test_architecture.py)
  - [backend/tests/test_architecture_fe_rust.py](../../backend/tests/test_architecture_fe_rust.py)
  - [backend/tests/test_architecture_ts_budgets.py](../../backend/tests/test_architecture_ts_budgets.py)
- 审核证据与实测截图：
  - `E:/item-review/myAgent-7807b14-review/manual-boundary/manual-boundary-report.md`
  - `E:/item-review/myAgent-7807b14-review/manual-boundary/visual/shots/manifest.json`（及 `01`–`05` PNG 截图）
  - `E:/item-review/myAgent-7807b14-review/manual-boundary/logs/codex-e2e-result.json`
  - `E:/item-review/myAgent-7807b14-review/manual-boundary/human-signoff.json`
  - `E:/item-review/myAgent-7807b14-review/acceptance.json`
  - `E:/item-review/myAgent-7807b14-review/manual-boundary/visual/workbench_server.py`
  - `E:/item-review/myAgent-7807b14-review/manual-boundary/run_smoke_and_capture.py`
  - Owner 附带报告截图：`C:/Users/zhao/AppData/Roaming/orca/agent-session-attachments/64eb33ec-222b-44af-8c60-a43310a2b77a/orca-paste-1795844723137-5e851092-bff3-4564-bc8e-f94e6d79e196.png`

### 10.2 上游参考仓库（`stablyai/orca` @ `main`）
- 设计指南与双主题/UX 规范：
  - https://github.com/stablyai/orca/blob/main/docs/STYLEGUIDE.md
  - https://github.com/stablyai/orca/blob/main/docs/styleguide/color.md
  - https://github.com/stablyai/orca/blob/main/docs/styleguide/ux-rules.md
  - https://github.com/stablyai/orca/blob/main/src/renderer/src/assets/main.css
- 工作区导航、Agent 树自由展开与原地重命名（含 IME 守卫）：
  - https://github.com/stablyai/orca/blob/main/src/renderer/src/app-shell/AppWorkspaceShell.tsx
  - https://github.com/stablyai/orca/blob/main/src/renderer/src/components/sidebar/index.tsx
  - https://github.com/stablyai/orca/blob/main/src/renderer/src/components/sidebar/SidebarSectionHeader.tsx
  - https://github.com/stablyai/orca/tree/main/src/renderer/src/components/sidebar
  - https://github.com/stablyai/orca/blob/main/src/renderer/src/lib/ime-composition-keyboard-event.ts
- 右侧面板与只读文件浏览交互：
  - https://github.com/stablyai/orca/tree/main/src/renderer/src/components/right-sidebar
- 标签页、终端分屏与保活机制：
  - https://github.com/stablyai/orca/blob/main/src/renderer/src/components/tab-bar/TabBar.tsx
  - https://github.com/stablyai/orca/blob/main/src/renderer/src/components/tab-group/TabGroupPanel.tsx
  - https://github.com/stablyai/orca/blob/main/src/renderer/src/components/tab-group/TabGroupSplitLayout.tsx
  - https://github.com/stablyai/orca/blob/main/src/renderer/src/app-shell/chrome/TitlebarMainStrip.tsx
  - https://github.com/stablyai/orca/blob/main/src/renderer/src/components/terminal/workbench/TerminalWorkbenchContainer.tsx
  - https://github.com/stablyai/orca/blob/main/src/renderer/src/components/terminal/workbench/TerminalWorktreeSplitSurface.tsx
  - https://github.com/stablyai/orca/blob/main/src/renderer/src/components/pane-resize/PaneSplitResizeHandle.tsx
- 任务与 Agent 状态呈现：
  - https://github.com/stablyai/orca/blob/main/src/renderer/src/components/agent/status/AgentStateDot.tsx
  - https://github.com/stablyai/orca/blob/main/src/renderer/src/components/agent/status/AgentChildRowContent.tsx
  - https://github.com/stablyai/orca/blob/main/src/renderer/src/components/native-chat/tools/tasks/NativeChatTaskList.tsx
  - https://github.com/stablyai/orca/blob/main/src/renderer/src/components/task-page/TaskPage.tsx
  - https://github.com/stablyai/orca/blob/main/src/renderer/src/components/task-page/ListBands.tsx

---

## 11. 交付与验收归档记录（2026-11-28）

### 11.1 本地交付提交链（`main`）
- `6474b08` — `docs: organize specs, plans, and frontend design assets under docs/`（文档体系、设计规范、Figma 与高保真交互原型资产）
- `b3a93f5` — `feat(backend): add read-only workspace file listing and safe preview endpoints`（Phase 5 只读 `GET /api/workspace/files`、`GET /api/workspace/file` 及越界 symlink/敏感密钥/二进制/截断测试）
- `7a8bd05` — `feat(frontend): implement dual-theme workbench, agent tree rename, keep-alive terminals, and right inspector`（Phase 0–5 全量前端实现、8 个 Vitest 测试套件及二轮复审缺陷修复）

### 11.2 全栈自动化门禁实测（`uv run --project backend python scripts/verify.py`，退出码 `0`）
- **架构与预算**：`158` 份源码通过行数（`<= 250`）、AST 形参（`<= 5`）、公开方法（`<= 5`）、四层单向依赖及零业务 Rust 检查。
- **后端**：`ruff check` / `ruff format --check`（99 files）与 `pyright`（`0 errors, 0 warnings`）全通过；`pytest` **`153 passed, 2 skipped`**（2 项跳过为 Windows 下仅 POSIX 进程组用例）。
- **前端与桌面**：`tsc`（app + test）与 `biome check`（78 files, `0 errors`）通过；`vitest` **`17 passed (17), 49 passed (49)`**；`check_ts_budgets.mjs`（59 files）通过；`vite build`（110 modules，`dist` 综合 SHA256: `466AE9876E7E291AFA015CB355755D8F4D5D05D564DA63619F3665CC2C3566AB`）通过；`cargo check` 通过。

### 11.3 独立三轴复审、13 态实机核验与 Owner 放行
- **三轴只读复审与整改闭环**：首轮复审检出并修复了 Agent 双挂重命名自失焦、`RightInspectorPanel` 与 `useWorktreeDiff` Tab 分裂、`useWorkspaceFiles` StrictMode 竞态、`workspace_files.py` 越界 symlink 目录泄漏与后缀遗漏、`1024×680` 顶栏主按钮裁剪、Windows ConPTY 首个可见输出判定、残留提示条遮挡及 Markdown 行内粗体渲染等全部 High/Medium 问题。
- **13 态实机重拍视觉复审**：在线运行 `console_errors = []`、`page_errors = []`、13 项运行时交互断言全 `true`（含 `xterm_light_bg: "rgb(252, 251, 249)"`）；独立视觉复审子代理判定 **13/13 张 PASS，剩余 High = 0、Medium = 0**。
- **Owner 确认放行**：`2026-11-28`（本地提交 `6474b08` / `b3a93f5` / `7a8bd05` 后），Owner 明确确认通过并批准更新文档验收状态（`decision: "Accepted"`, `user_statement: "确认通过，更新文档状态"`，`visual_annotations_saved: false` —— 直接确认放行，无独立打点批注落盘）。
