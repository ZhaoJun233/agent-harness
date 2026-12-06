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
- **双主题与「外观与布局」菜单（Dark / Light / System 三态主题）**：首屏通过 `StartupGuard` 核验 `app: "agent-harness"` 身份指纹并支持离线超时故障分层；顶栏右侧收敛 `AppearanceMenu`（深色暖炭黑 `#0c0a09` / 浅色暖纸白 / 跟随系统三态切换、终端始终保持深色开关 `terminalForceDark` 与「恢复默认布局」）及三主区独立开关图标组；`tauri.conf.json` 窗口底色与 `#0c0a09` 对齐消除启动闪屏，`xterm.js` 配色动态更新而不重启 PTY。
- **自由工作台、6 处拖拽与全关空画布**：左栏、终端画布与右侧工作台均可独立开关（关闭终端后右侧自动占满 `100%` 主区；终端与右侧全关时展示 `EmptyWorkbenchCanvas` 一键入口）；全画布 6 处均接入 `SplitSash` 发丝线分隔条（含 `data-resizing` 全局锁防 `iframe` 吞指针事件、阈值吸附折叠与双击复位），取消 `< 1280px` 右栏 `fixed` 覆盖断崖，空间受限时优先自动折叠左栏。
- **左侧多仓常驻树、Agent 重命名与垂直分栏**：支持折叠、拖拽调宽（`180px–480px`，拖至 `< 130px` 自动吸附折叠，双击复位 `268px`）及树与任务队列之间的 `20%–80%` 垂直 `SplitSash` 分栏；展示全部常驻仓库树（每仓可独立展开 `1~4` 个 `AgentTreeRow`、显示状态点、后台待审红点、后台保活运行状态与空闲关闭入口，点按后台运行槽位可自动唤回终端画布）与当前聚焦仓任务队列；Agent 别名按 `repo_root` 存于 `localStorage`（上限 32 字符，支持双击/`F2`/右键菜单与 CJK IME 守卫）；后台非聚焦仓触发高危审批时顶栏弹出待审提示条而不抢占焦点。
- **Hairline 跨仓多终端分屏与保活**：移除外层卡片壳改为 `1px` 发丝线无隙分舱与顶部 `2px` 聚焦强调条；支持 `1~4` 槽位 `+`/`×` 自由开关（空闲直接隐藏，运行中弹出「隐藏到后台保活」或「强杀并关闭」二选一气泡）、2 屏左右/上下切分与 `20%–80%` 拖比例、3–4 屏行列独立拖拽与单窗格最大化、窄屏 `SlotTabBar` 与 `11–16px` 字号调节；按 `${workspaceId}:${agentId}` 扁平挂载并通过 CSS `hidden + inert` 保持非聚焦仓与后台槽位 PTY 不断连。
- **右侧单行可关闭四标签检视面板（`RightInspectorPanel`）**：合并为 `@container` 单行可关闭动态页签头（`×`/中键关闭，尾部 `+` 重开，全关自动收起右栏），支持左缘拖宽（`24%–82%`）与临时「宽视图」，集成四标签：
  1. `代码编辑`：基于 CodeMirror 6，查看范围切换与路径面包屑收口为单行，侧栏文件树支持 `160px–360px` 拖宽与折叠；按仓保活最多 `12` 个文件 Tab（支持中键关闭与「关闭其他/右侧/全部」菜单；关闭「代码编辑」页签仅收起视图，保留未保存草稿与切仓/关窗守卫）、SHA-256 `expected_etag` 乐观锁保存、Markdown 安全预览、敏感文件脱敏与选区 `@path:Lstart-Lend` 一键回流终端。
  2. `变更 Diff`：左侧文件清单支持 `160px–360px` 拖宽与折叠，展示 `A/M/D/R` 状态角标、增删统计、点击具体 Diff 行回流聚焦终端及目标分支合并/清理隔离区入口。
  3. `运行日志`：展示清洗 ANSI 后的任务日志并带告警红点提示。
  4. `页面预览`：顶部压缩为单行地址栏 + 可展开次级端口/视口条，接入独立临时端口透明反向代理（HTTP + HMR WS + 回环 SSRF 白名单 + 双密钥隔离），支持桌面/平板/手机及拖右/下边缘自定义像素宽高的「自由模式」（实时 `W × H px` 浮标）；开启 `Design Mode` 后支持悬浮高亮、选区微调、`DesignSelectionCard` 折叠与 `160px–55%` 上下拉伸、按需调用本机 Edge/Chrome CDP 局部 PNG 截图与日志采集，统一落盘 `.harness/design-notes/<id>.md` 并支持「发往聚焦终端（默认不按回车）」与「转为新建任务」双出口。
- **全局快捷键、目录选择与关窗保护**：支持 `Ctrl/Cmd+B`（左栏）、`Ctrl/Cmd+\``（终端区）、`Ctrl/Cmd+J`（右栏）、`Ctrl/Cmd+Shift+F`（聚焦主区最大化/还原）、`Ctrl/Cmd+Shift+W`（关闭活跃编辑器标签）、`Ctrl/Cmd+Shift+L`（切换主题）、`F2`（侧栏重命名）；`Esc` 带 `isComposing || keyCode === 229` IME 守卫且跳过输入框与 `.xterm`，仅用于关闭右键菜单/重命名/非安全弹窗或清空 Design 选区（不再关闭右侧面板）；`WorkspacePickerModal` 支持输入新路径后直接确认切换；关窗时通过 `useCloseGuard` 汇总全部常驻仓活跃任务与未保存编辑标签并弹出 `CloseConfirmModal`。
