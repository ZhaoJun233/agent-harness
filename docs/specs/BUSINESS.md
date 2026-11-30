# BUSINESS.md — Agent Harness 业务规格与核心工作流

> 本文定义 Agent Harness 的产品定位、业务边界、用户角色、状态流转与人机交互业务规则。相关技术与接口契约见 [ARCHITECTURE.md](./ARCHITECTURE.md)、[API.md](./API.md) 与 [SPEC.md](./SPEC.md)。

---

## 1. 定位、目标与非目标

- **产品定位**：本地多 CLI Agent 并行隔离与真终端编排工作台。面向本地开发者调度 `1~4` 个 CLI Agent（`claude`、`codex`、`gemini`、`shell` 或 `custom`）在彼此隔离的 Git Worktree 中并行研发、自动验收自修、安全审批并审查合并回主分支。
- **核心业务目标**：
  1. **物理隔离并行执行**：每个编排任务拥有独立 Git Worktree 隔离舱（`<repo_root>/.harness/worktrees/<task_id>`）与分支（`harness/<task_id>`），通过秒级环境嫁接避免重复安装依赖。
  2. **可控自动化闭环**：支持任务 DAG 依赖调度、`Verify-on-Stop` 自动验收、单次会话最多 1 轮带错回炉自修（`auto_fix`），以及保留真实 PTY 交互接管能力。
  3. **高危行为人工闸门**：通过终端输入行拦截与外部 CLI Hook 网关对命令分级，凡越界路径、危险 Git 远端推送或外网敏感传输一律挂起等待人工放行或拒绝。
  4. **可审计的合并、受控代码编辑与页面可视化批注**：提供跨父分支/嫁接剥离后的结构化红绿 Diff、冲突自动回滚保护、内置 CodeMirror 6 多标签受控代码编辑（乐观锁防覆盖与脱敏保护），以及内置本机回环页面预览、Design Mode 可视化选区与按需 CDP 局部截图批注回流。
- **明确非目标（Out-of-Scope）**：
  - 不提供云端协同、远程多租户或容器沙箱调度，服务严格绑定本机回环地址；
  - 不提供文件树新建/删除/重命名与浏览器内 Git `add/commit` 暂存（代码编辑器仅聚焦已有文本文件受控编辑与防覆盖保存）；
  - 不引入 LangChain、CrewAI、SQLAlchemy、Redux 或 Monaco Editor 等重型框架。

---

## 2. 使用者与调用方角色

| 角色 / 调用方 | 接入方式 | 权限标识 / 来源约束 | 主要业务职责 |
| :--- | :--- | :--- | :--- |
| **Tauri 桌面用户** | `Agent Harness` 桌面端 | `X-Harness-Client: desktop-ui`、`X-Harness-Parent-Pid`、Tauri WebView Origin | 管理多仓常驻、编排 `1~4` 槽位并行任务、交互式真终端、高危审批、受控代码编辑、Diff 合并与页面预览批注 |
| **纯浏览器开发者** | 本地浏览器（`--web-only`） | `X-Harness-Client: desktop-ui`、`http://127.0.0.1:5173` / `localhost:5173` | 在无 Rust 环境下通过 Web UI 使用完整编排、终端、审批与预览能力 |
| **外部 CLI Agent Hook** | `POST /api/policy/check` | `X-Harness-Client: cli-hook`（或 `desktop-ui`） | 在外部 CLI 执行 Shell 工具前询问安全放行判定，断连自动撤销挂起审批 |

---

## 3. 核心业务流程与状态机

### 3.1 多仓库常驻生命周期与聚焦切换

- **启动探测与持久化恢复**：后端通过 `WorkspaceRegistry` 管理最多 `MAX_OPEN_WORKSPACES = 8` 个同时挂载的 `WorkspaceSession`（每个仓库拥有基于规范化路径生成的确定性短 ID `ws-<sha256[:12]>`）；启动时解析 `--workspace`（未指定且当前目录不可写时回退用户默认工作区）并按需恢复 `open_workspaces.json` 中的有效仓库，将 `.harness/` 登记至 `--git-common-dir/info/exclude`。
- **最近工作区与常驻清单**：最近工作区（`recent_workspaces.json`，上限 `8` 条）与常驻打开清单（`open_workspaces.json`）均通过跨进程文件锁 + `os.replace` 原子落盘（Windows `%LOCALAPPDATA%\AgentHarness\`，POSIX `~/.agent-harness/`）。
- **零阻塞聚焦与按仓独立卸载**：调用 `POST /api/workspaces/{ws_id}/focus` 切换聚焦仓库时，即使其他常驻仓正在运行 Agent 亦允许自由切换且后台 PTY 持续保活；调用 `DELETE /api/workspaces/{ws_id}` 卸载关闭某仓库时，仅当**该仓自身**存在活跃 Agent/编排运行中才返回 `409 CONFLICT`，卸载仅排空并释放该仓独立 `drain_gate`、锁、数据库与终端会话，零影响其他常驻仓。

### 3.2 任务看板、DAG 依赖调度与失败回退

```mermaid
stateDiagram-v2
    [*] --> PENDING: POST /api/workspaces/{ws_id}/tasks
    PENDING --> RUNNING: Orchestrator 原子抢单 (全部 depends_on = COMPLETED)
    RUNNING --> PENDING: defer_claimed_task (存在多未合并父分支冲突)
    RUNNING --> WAITING_APPROVAL: PolicyProxy 挂起等待人工审批
    WAITING_APPROVAL --> RUNNING: 审批通过/拒绝返回继续执行
    RUNNING --> VERIFYING: 主进程退出码为 0 且配置 verify_cmd
    VERIFYING --> RUNNING: auto_fix=true 且首轮失败 -> 第 2 轮带错回炉
    VERIFYING --> COMPLETED: verify_cmd 退出码 0 -> 创建 snapshot_commit
    RUNNING --> COMPLETED: 主进程退出码 0 且无 verify_cmd -> 创建 snapshot_commit
    RUNNING --> FAILED: 超时 / 非零退出 / 强杀 / 取消
    VERIFYING --> FAILED: 验收超时 / 第 2 轮仍失败 / verify_cmd 被拒
    FAILED --> PENDING: POST /api/workspaces/{ws_id}/tasks/{id}/retry (安全清理旧隔离区并重排)
```

- **依赖校验**：创建任务（`POST /api/workspaces/{ws_id}/tasks`）时服务端统一分配 `task_id`（UUID 短串），校验全部 `depends_on` 父任务存在，天然阻止依赖环路。
- **原子抢单与滞后重排**：空闲工作协程通过 SQLite `BEGIN IMMEDIATE` + `json_each` 事务抢单，仅当任务为 `PENDING` 且全部 `depends_on` 均为 `COMPLETED` 时才将其置为 `RUNNING` 并递增 `attempt_count`。
- **失败重试与安全删除**：
  - 仅 `FAILED` 状态允许执行 `retry_task`（支持改写 `prompt` 与 `verify_cmd`），若曾遗留同名隔离区则先通过 `WorktreeManager` 安全清理再重置为 `PENDING`；
  - 活跃任务（`RUNNING`、`WAITING_APPROVAL`、`VERIFYING`）或被未完成子任务依赖的任务禁止删除（`409 CONFLICT`）。

### 3.3 自动编排、Verify-on-Stop 与 1 轮自动回炉

- **预设与终端模式分离**：
  - `OrchestratorConfig` 允许选择 `claude`、`codex`、`gemini` 或 `custom` 启动 `1~4` 个槽位；交互式 `shell` 预设严禁用于自动任务队列，仅用于手动终端启动（`POST /api/workspaces/{ws_id}/agents/{id}/start`）；
  - `custom` 预设必须提供非空 `custom_cmd`，非 `custom` 预设严禁附带 `custom_cmd`。
- **Prompt 外置落盘与超时保护**：
  - 任务 Prompt 与回炉报错上下文写入主仓库 `.harness/prompts/<task_id>.md`，通过命令行参数与 `HARNESS_PROMPT_FILE` 安全传入，避免多行文本 Shell 转义注入；
  - 单次主任务默认超时 `task_timeout_sec = 900s`（上限 `86400s`），验收命令默认超时 `verify_timeout_sec = 300s`（上限 `86400s`）。
- **Verify-on-Stop 与单轮自修**：
  - 主 CLI 进程退出码为 `0` 且配置 `verify_cmd` 时进入 `VERIFYING`，经策略门检查后在同隔离舱执行验收命令；
  - 若验收失败且开启 `auto_fix=true`，系统将压缩后的失败输出（`summarize_output`）追加到 Prompt 的 `Auto-Fix` 章节，在原隔离舱内重启 CLI 最多自修 `1` 轮（第 2 轮）；第 2 轮仍失败则标记 `FAILED`；
  - 全部终端与验收输出实时流转至终端 WS，并按轮次分隔横幅追加写入 `.harness/logs/<task_id>.log`。

### 3.4 Git Worktree 隔离舱、单父分支接力与安全清理

- **分支接力与冲突退让**：
  - `resolve_task_base_ref` 检查该任务的 `depends_on` 父任务：已合并入当前分支的父任务无分支残留风险；若存在 **1 个**未合并父分支，子任务继承该父任务的 `snapshot_commit` 作为 `base_commit` 继续接力开发；
  - 若存在 **>= 2 个**未合并父分支，触发保守冲突退让（`defer_claimed_task`），将任务退回 `PENDING` 留待人工先合并至少一支后再执行。
- **环境嫁接与防泄密剥离**：
  - 创建隔离区时自动嫁接主仓库的 `node_modules`（Windows Junction / POSIX Symlink）与根目录 `.env*` 文件，全部嫁接记录写入 `.harness/env-links/<worktree_id>.json`；
  - 查看 Diff（`GET /api/workspaces/{ws_id}/worktrees/{id}/diff`）与合并（`POST /api/workspaces/{ws_id}/worktrees/{id}/merge`）前，强制依据清单剥离或过滤嫁接文件；合并采用 `--no-ff`，冲突时自动 `git merge --abort` 并返 `409 CONFLICT`。
- **清理前指针先拆原则**：
  - `DELETE /api/workspaces/{ws_id}/worktrees/{id}` 严格校验当前无活跃占用且无未完成子任务引用后，先校验所有未托管指针与符号链接环，对内部/已提交外部指针优先调用 `unlink_pointer_sync` 拆解，再执行带退避校验的 `git worktree remove --force`，确保绝不递归误删主仓库 `node_modules` 或外部链接目标。

### 3.5 三级命令安全策略与人工审批

| 风险等级 | 触发条件示例 | 系统处理行为 |
| :--- | :--- | :--- |
| **`BLOCKED`** | `fork` 炸弹、`mkfs`/`diskpart`/`fdisk`/`format`/`dd of=/dev/`、`shutdown`/`reboot`/`bcdedit`、根目录递归删除（`rm -rf /` 等） | 立即拦截拒绝：自动编排返回退出码 `126`/终止，手动 `POST /api/workspaces/{ws_id}/agents/{id}/start` 返 `403 FORBIDDEN`，CLI Hook 返 `allowed=false` |
| **`REQUIRES_APPROVAL`** | 越界访问活跃沙箱（`worktree_root` 与 `.harness/prompts` 之外）或含 `~`/`\\`/环境变量逃逸、`git push`/危险 `git reset --hard` 等、`sudo`/`su`/`runas`/`doas`、PowerShell `-EncodedCommand`、`ssh`/`scp`/`rsync`、非回环 `curl`/`wget`/`iwr` 上传 | 广播 `approval_required` 挂起等待人工审批；任务与槽位同步进入 `WAITING_APPROVAL`；若请求方（CLI Hook 或工作协程）断开或取消，自动置为拒绝并广播 `approval_resolved` |
| **`SAFE`** | 在活跃沙箱目录内且不命中高危/阻断规则的常规开发、测试、Git 本地提交操作 | 自动放行（`allowed=true`） |

- **任务级免问缓存边界**：人工点击「批准并记住当前任务同类操作」（`allow_task_similar=true`）时，仅针对 `(agent_id, task_id, action_type)` 生效；手动交互终端（`task_id = null`）禁用免问勾选；任务结束、被强杀或看门狗关闭时立即清空对应作用域缓存。

---

## 4. 桌面工作台前端交互规则

- **首屏守卫与连接生命周期（`StartupGuard`）**：前端启动探测 `/api/health` 核验 `app === "agent-harness"`，识别 `PORT_CONFLICT`、多桌面窗口 `X-Harness-Parent-Pid` 冲突或 Sidecar 启动失败；连续 `NETWORK_ERROR` 超阈值进入离线诊断分层并保留重试与「退出应用」入口。
- **双主题与终端联动**：支持 `dark`（暖炭黑）、`light`（暖纸白）、`system`（跟随系统）三态切换，首屏同步注入 `data-theme` 防闪烁；`xterm.js` 配色随主题动态更新而不重启 PTY，并提供「终端始终保持深色」偏好开关（`terminalForceDark`）。
- **左侧多仓常驻树与工作 Agent 别名**：支持折叠及拖拽调宽（`240px–420px`），展示「全部常驻仓库树（每仓可独立展开 `1~4` 个 `AgentTreeRow`、显示状态点、后台待审红点与空闲关闭入口，并支持 `+ 打开仓库` 并列挂载）」与「当前聚焦仓库的可折叠任务队列」。Agent 别名按 `repo_root` 维度存于前端 `localStorage`（上限 32 字符），支持双击 / `F2` / 右键菜单原地重命名（带 CJK IME 守卫），不改后端 `agent_id` 主键；后台非聚焦仓触发高危审批时在顶栏显示全局待审提示条而不抢占键盘焦点，点击一键切仓审批。
- **跨仓多终端分屏与保活**：宽屏支持聚焦仓 `1~4` 网格分屏及任意单窗格展开，窄窗（`1024×680`）自动或手动切换为 `SlotTabBar` 标签模式；按 `${workspaceId}:${agentId}` 懒挂载并通过 CSS `hidden + inert` 保持非聚焦仓活跃终端连接不断开，支持 `11–16px` 字号调节。
- **右侧统一四标签检视面板（`RightInspectorPanel`）**：支持折叠、左缘拖拽调宽（上限 `75%` 视口）与一键临时「宽视图」，集成四个标签页：
  1. `代码编辑`：基于 CodeMirror 6，支持主仓库 ↔ 各 `agent-N` Worktree 切换、目录树懒加载、按仓库分桶保活最多 `12` 个文件 Tab（切换仓库保留打开标签与未保存草稿、关闭单仓时在 `WorkspaceClosePrompt` 选择保存/放弃后再卸载清理、带未保存圆点与内联关闭确认）、`Ctrl/Cmd+S` 乐观锁保存（保存中锁定重载与关闭防竞态）、活跃 Worktree 黄色协同提示、磁盘冲突 `409` 重载/强制覆盖栏、纯前端安全 Markdown 预览（CSS `hidden` 保活编辑器撤销栈与光标）、全路径段 `.env*`/`.envrc`/私钥脱敏与二进制/超限保护，以及选中代码片段 `@path:Lstart-Lend` 安全回流聚焦终端。
  2. `变更 Diff`：展示 `A/M/D/R` 文件状态角标、增删统计、点击具体 Diff 行一键带行号与片段回流聚焦终端，以及明确目标分支的合并/清理隔离区入口。
  3. `运行日志`：展示清洗 ANSI 后的任务日志并带告警红点提示。
  4. `页面预览`：连接任意本机已运行回环开发服务（附常见端口快捷探测），经由后端独立临时端口透明反向代理（HTTP + HMR WS + 严格回环 SSRF 白名单 + 跨站安全直返鉴权与 `auth_token`/`bridge_token` 隔离）渲染于桌面/平板/手机等比缩放视口；开启 `Design Mode` 后支持悬浮高亮、点击锁定与父子层级微调，并可按需勾选调用本机预装 Edge/Chrome CDP 按 `scroll_x`/`scroll_y` 滚动对齐后截取元素局部 PNG（`.harness/design-captures/cap-*.png`）与深度 Console/Network 日志（无浏览器时禁用勾选并优雅降级纯文本不阻塞），统一落盘 `.harness/design-notes/<id>.md` 并提供「发往最新聚焦终端（默认不按回车）」与「一键转为新任务」双出口。
- **全局快捷键、目录选择与关窗保护**：支持 `Ctrl/Cmd+B`（左栏）、`Ctrl/Cmd+J`（右栏）、`Ctrl/Cmd+Shift+L`（切换主题）、`F2`（侧栏选中行重命名）、`Esc`（带 `isComposing || keyCode === 229` IME 守卫且跳过输入框与 `.xterm`，逐级关闭右键菜单/取消重命名/关闭非安全弹窗/收起右栏）；`WorkspacePickerModal` 在用户输入新路径后即使未点击跳转直接确认，也会自动浏览校验该路径并切换；关窗时通过 `useCloseGuard` 汇总检测全部常驻仓的活跃任务与未保存代码编辑标签并弹出二次确认 `CloseConfirmModal`。
