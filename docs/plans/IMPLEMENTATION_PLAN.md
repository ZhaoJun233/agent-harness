# Multi-Agent Harness 规范完善与全链路实施计划（双路子代理终审定稿版）

> [!IMPORTANT]
> **计划状态说明**：本文件已归档至 `docs/plans/IMPLEMENTATION_PLAN.md`。原规划的 **Milestone 0–4 已全部完成实现、多轮复审加固与人工边界验收（交付基线：`main @ 7807b14`）**，现作为系统基线与历史里程碑规范保留。
>
> 基于 `7807b14` 实测截图与 `stablyai/orca` 设计对标的后续前端与最小只读预览重构计划，详见同目录 **[FRONTEND_REFACTOR_PLAN.md](./FRONTEND_REFACTOR_PLAN.md)**（Phase 0–5；D1 修订 + D2–D8 决策已于 `2026-11-28` 获 Owner 批准锁定）。

---

## 1. 全景工作流（建成后的日常使用体验）

1. **选项目秒进**：启动先展示清爽唤醒过渡页并核对 `app: "agent-harness"` 身份指纹；顶栏支持「最近项目」下拉秒切与可视化目录弹窗点选（自动跳过系统无权限目录）；同时自动点亮本机已安装的 CLI 工具（🟢 `Claude` / `Codex` / `Gemini` / `Shell`）。
2. **排单支持流水线与后悔药**：新建任务可填多行需求、验收命令与**前置依赖任务**；未开始任务可随时取消删除，失败任务支持改词后**一键重试**。
3. **多工位隔离 + 0.1 秒环境嫁接**：点击「全部启动」，`1~4` 个真终端分屏各自创建独立 Git 隔离舱，自动映射主仓库 `node_modules` 并复制本地 `.env*`（登记至隔离清单，合并与看 Diff 时自动剥离绝不泄密，清理时先拆指针绝不误删主仓库依赖）。
4. **验收自愈 + 超时兜底**：任务完成自动跑验收；若验收报错且开启了「自动回炉」，系统自动将报错喂回给 Agent **原位自修最多 1 轮**；遇死循环则由超时保护自动强杀释放工位。
5. **懂分寸的安全护栏 + 本地防盗连**：隔离舱内常规删改零打扰，越界、强推远端（`git push`）或高危系统命令冻结终端弹窗审批（支持任务级「同类操作不再询问」）；全量 `/api/*` 接口（除基础健康指纹外）强制校验 `X-Harness-Client` 头，彻底封死任何浏览器网页探测或偷连。
6. **顺手终端与清晰审查**：终端内置智能按键（框选文字时 `Ctrl+C` 复制、无选区时中断，`Ctrl+V` 原生括号粘贴防重影与误执行）；审查抽屉提供左侧改动文件秒跳、右侧红绿对照、完整历史运行日志 Tab，以及「合并回当前分支」与「清理隔离区」。运行中误点右上角 `×` 自动弹窗二次确认。

---

## 2. 五阶段确认的 17 项升级与终审安全加固总表

| 阶段 | 升级特性 | 终审合入的防坑细节 |
| :--- | :--- | :--- |
| **M0** | ① 一键门禁脚本 + AST 行数/方法数自动扫描 | 使用 `uv run --project backend python scripts/verify.py` 跨目录寻址；M0 同步建 `test_architecture.py` 消除空跑 `pytest` 退出码 `5`；`@property` 豁免方法计数 |
| **M0** | ② 升级 Biome 2.x 原生检查 Tailwind CSS | 采用 `@biomejs/biome@^2.4.0` 本地 Schema，启用 `assist.actions.source.organizeImports: "on"` 与 `css.parser.tailwindDirectives: true` |
| **M0** | ③ 极简中文上手指南 `README.md` | 收录环境要求、开发秒开、纯浏览器模式、桌面端打包及外部 CLI Hook 配置说明 |
| **M1** | ④ 隔离区秒级嫁接 `node_modules` / `.env*` | 记录嫁接清单 `.harness/env-links/<id>.json` 并写入 `info/exclude`；提交/合并前自动剔除嫁接 `.env*` 防秘钥入库；清理前先用 `os.rmdir` 安全拆解 Windows Junction |
| **M1** | ⑤ 任务前置依赖链（`depends_on`）与分支接力 | 父任务 `COMPLETED` 时立即在隔离分支生成快照提交并记录子任务 `base_commit`（确保子任务继承完整代码且 Diff 仅含自身改动）；多未合并父分支暂缓抢单；未完成子任务依赖的隔离分支禁止提前删除（返 `409`） |
| **M1** | ⑥ 失败一键重试与排队任务删除 | `retry` 仅针对 `FAILED` 任务（清理旧重名隔离分支后重排 `PENDING`）；删除任务同步广播 `task_deleted` 事件 |
| **M2** | ⑦ 验收失败自动带错回炉修 1 次（可开关） | 抽离 `core/task_executor.py`；按「单次领取会话内最多自修 1 轮」计数（不受历史手动重试次数影响），仅在主进程退 `0` 且验收失败时触发 |
| **M2** | ⑧ 单任务与验收超时保护 | 每轮执行与验收独立计 `asyncio.timeout`，超时强杀整棵进程树（含运行中的验收子进程）并追加超时标记 |
| **M2** | ⑨ 隔离区内免打扰 + 本任务同类免问 | 免问缓存严格绑定 `(task_id, 细粒度 action_type)` 且仅在 `task_id != None` 及批准时生效（手动自由终端禁用该勾选防越权），任务终态立即清空 |
| **M2** | ⑩ 历史任务完整终端日志落盘 | 单任务跨自修轮次以分隔横幅追加至 `.harness/logs/<task_id>.log`；读取时清洗 ANSI 控制符；隔离区清理后置空 `worktree_id` 使抽屉自动切至日志视图 |
| **M3** | ⑪ 终端智能 `Ctrl+C / Ctrl+V` 与清屏按钮 | 仅拦截 `keydown`：有选区 `Ctrl+C` 复制并清选区阻止发 `\x03`；`Ctrl+V` 直接 `return false` 交由原生 `paste` 处理，杜绝双重粘贴并保留多行括号粘贴保护 |
| **M3** | ⑫ 本机 CLI 工具安装状态绿灯体检 | `GET /api/presets` 用清洗后的环境 `shutil.which` 探测 `.cmd`/可执行路径，未安装项置灰防误点 |
| **M3** | ⑬ 最近仓库记忆 + 可视化选目录弹窗 | `fs_browser.py` 使用 `scandir` 并捕获 `OSError` 自动跳过 `System Volume Information` 等无权限系统目录 |
| **M3** | ⑭ 结构化红绿 Diff + 历史运行日志双标签 | `types/diff.ts` 纯函数拆解文件级增删统计与红绿行块，顶部一键切看完整运行日志 |
| **M4** | ⑮ 运行中点 `×` 关窗防手滑二次确认 | 守卫集中挂载在单例 `useHarnessState.ts`（防多面板连弹 4 次）；Tauri `capabilities/default.json` 显式授权 `core:window:allow-close` 与 `core:window:allow-destroy` |
| **M4** | ⑯ 启动连接过渡屏 + `agent-harness` 身份指纹 | 首屏轮询 `/api/health` 核验专属 `app` 字段，识别端口占用冲突并给出中文排障指引 |
| **M4** | ⑰ 全接口 `X-Harness-Client` 防伪头 + 非空 `Origin` | 除 `/api/health` 基础指纹外，**全部 `GET/POST/DELETE /api/*`** 均强制校验 `X-Harness-Client`（CORS `allow_headers` 显式放行白名单源），WS 严拒 `"null"` 来源 |

---

## 3. Milestone 0：三份规范文档与配置修订细则

1. **[AGENTS.md](../../AGENTS.md)**：
   - 明确双模桌面壳职责（`lib.rs` 仅用官方 `ShellExt` 在生产态托管 `--parent-pid` Sidecar，零业务 Rust）、Biome 2.x 依赖锁定、CORS 与 WS 白名单 + `X-Harness-Client` 全接口防护；
   - 明确分层规则：**允许各上层向下引用共享契约层（后端 `models/`、前端 `types/`）**，严禁任何逆向导入以及跨过核心层的直连（禁止 `api -> db`、`components -> services`），并通过 Ruff `banned-api` 机械化卡点；
   - 补齐跨平台进程树清理（POSIX `os.killpg` / Windows `taskkill /F /T`）、Prompt 外部落盘、Junction 先拆指针再删目录、Ruff `ASYNC240`/`ASYNC109`/`PLR0913`（含 `self <= 5`）及一键门禁 `uv run --project backend python scripts/verify.py`。
2. **[CLEAN_CODE.md](../specs/CLEAN_CODE.md)**：
   - 明确 `WorkspaceRuntime`（`AsyncExitStack` 托管资源生命周期）与无状态前端 `services/` 工厂模式；
   - 回调类型统一为 `Callable[[str], Awaitable[None]]`；
   - 量化声明单文件 `<= 250 行`、单类公开方法 `<= 5 个`（`__init__`/`__aenter__`/`__aexit__` 与 `@property` 不计入方法数）由 `test_architecture.py` 自动强检。
3. **[SPEC.md](../specs/SPEC.md)**：完整同步下文架构图、1:1 数据契约、6 类 WS 事件、REST 路由全表与 Milestone 0–4 验收标准。
4. **[backend/pyproject.toml](../../backend/pyproject.toml) / [frontend/biome.json](../../frontend/biome.json) / `.gitignore` / `README.md`**：
   - `pyproject.toml` 增补 `pythonpath = ["."]`、`packaging` 依赖组、`tests/**/*.py` 忽略 `PLR2004`、`flake8-tidy-imports.banned-api`；
   - `biome.json` 升级至 Biome 2.x（启用 `organizeImports` 与 `tailwindDirectives: true`）；
   - 创建 `.gitignore` 与 `README.md`。

---

## 4. 系统分层与数据流架构图

```mermaid
flowchart TB
    subgraph Shell["src-tauri & scripts/ (Zero-Business-Rust Wrapper)"]
        Scripts["scripts/verify.py, dev.py, build_sidecar.py"]
        Tauri["tauri.conf.json + capabilities + lib.rs (ShellExt sidecar only)"]
    end

    subgraph FE["frontend/src (React 19 + Strict TS + Tailwind v4 + Biome 2.x)"]
        direction TB
        Comp["components/ (StartupGuard, Toolbar, WorkspacePickerModal, TaskBoard, TaskFormModal, DiffDrawer, TerminalPane, ApprovalModal)"]
        Hooks["hooks/ (useHarnessState [close guard], useHarnessActions, useWorktreeDiff, useAgentTerminal [smart Ctrl+C/V])"]
        Svc["services/ (apiClient.ts [X-Harness-Client], wsClient.ts [StrictMode-safe])"]
        Types["types/ (protocol.ts, diff.ts)"]
        Comp --> Hooks --> Svc --> Types
    end

    subgraph BE["backend/ (Python 3.12+ + FastAPI + aiosqlite WAL + PTY)"]
        direction TB
        API["api/ (security, deps, routes_workspace, routes_tasks, routes_agents, ws)"]
        Core["core/ (runtime, board, orchestrator, task_executor, terminal_hub, pty_runner, pty_adapter, worktree, worktree_diff, worktree_env, git_ops, fs_browser, task_logger, policy, policy_rules, line_guard, presets, compressor, events)"]
        DB["db/ (blackboard.py - isolation_level=None + asyncio.Lock + json_each)"]
        Models["models/ (schemas.py, requests.py, ws.py, errors.py)"]
        API --> Core --> DB --> Models
    end

    Shell -. "dev: scripts/dev.py | prod: --parent-pid watchdog" .-> BE
    Svc == "127.0.0.1:18420 (App Fingerprint + X-Harness-Client + Non-Null Origin)" ==> API
```

---

## 5. 前后端 1:1 数据契约与通信接口规格

### 5.1 核心枚举与具名模型（`models/` ⇄ `src/types/protocol.ts`）

- **契约映射准则**：后端响应 `T | None` 统一映射前端 `z.<type>().nullable()`；可选入参后端默认 `= None`、前端用 `.nullish()`；判别联合统一写为 `z.discriminatedUnion("type", [...]).readonly()`。
- **核心枚举**：
  - `TaskStatus`: `"PENDING" | "RUNNING" | "WAITING_APPROVAL" | "VERIFYING" | "COMPLETED" | "FAILED"`（强杀运行中任务统一归入 `"FAILED"` 以支持一键 `retry`）
  - `AgentStatus`: `"IDLE" | "RUNNING" | "WAITING_APPROVAL" | "VERIFYING" | "STOPPED" | "FAILED"`
  - `RiskLevel`: `"SAFE" | "REQUIRES_APPROVAL" | "BLOCKED"`
  - `CliPresetId`: `"claude" | "codex" | "gemini" | "shell" | "custom"`
- **6 类 `/ws/events` 判别联合事件**：
  1. `{"type": "agent_status", "payload": AgentSlotState}`
  2. `{"type": "task_updated", "payload": TaskSpec}`
  3. `{"type": "task_deleted", "payload": {"task_id": str}}`
  4. `{"type": "approval_required", "payload": ApprovalRequest}`
  5. `{"type": "approval_resolved", "payload": ApprovalRequest}`
  6. `{"type": "workspace_changed", "payload": WorkspaceInfo}`

### 5.2 HTTP REST 路由全表（除 `/api/health` 外全量校验 `X-Harness-Client`）

| 域 | 方法与路径 | 请求 / 响应模型 | 关键边界保障 |
| :--- | :--- | :--- | :--- |
| **系统与目录** | `GET /api/health` | `— -> HealthResponse` | 免头公开返回 `app: "agent-harness"`、`workspace`、`active_agents` |
| **系统与目录** | `GET /api/workspace/browse` | `?path=... -> DirectoryBrowseResponse` | 捕获 `OSError` 跳过无权限目录；标识含 `.git` 的文件夹 |
| **系统与目录** | `POST /api/workspace` | `SwitchWorkspaceRequest -> WorkspaceInfo` | 有活跃进程或编排循环运行中返 `409`；自动写 `--git-common-dir/info/exclude` |
| **系统与目录** | `GET /api/presets` | `— -> list[CliPresetStatus]` | 清洗环境后 `shutil.which` 探测各 CLI 是否可用及路径 |
| **任务看板** | `GET /api/tasks` | `— -> list[TaskSpec]` | 返回含 `depends_on`、`attempt_count`、`worktree_id` 的任务列表 |
| **任务看板** | `POST /api/tasks` | `CreateTaskRequest -> TaskSpec` | 校验前置任务 ID 存在性（服务端生成 UUID 根除环路），广播 `task_updated` |
| **任务看板** | `POST /api/tasks/{id}/retry` | `RetryTaskRequest -> TaskSpec` | 仅限 `FAILED` 任务；先安全清理旧重名隔离区再重置 `PENDING` |
| **任务看板** | `DELETE /api/tasks/{id}` | `— -> DeleteTaskResponse` | 运行中或被未完成子任务依赖返 `409`；清理日志/未合并隔离区并广播 `task_deleted` |
| **任务看板** | `GET /api/tasks/{id}/log` | `— -> TaskLogResponse` | 读取 `.harness/logs/<id>.log` 并清洗 ANSI 序列返回 |
| **编排与终端** | `GET /api/agents` | `— -> AgentsSnapshotResponse` | 返回 `orchestrator_running`、`auto_fix_enabled` 与槽位状态 |
| **编排与终端** | `POST /api/agents/{id}/start` | `StartAgentRequest -> AgentSlotState` | `BLOCKED` 返 `403`；需审批则立返 `WAITING_APPROVAL` 后台挂起 |
| **编排与终端** | `POST /api/agents/{id}/kill` | `— -> KillAgentResponse` | 连带强杀主 PTY 与验收子进程树，清空免问缓存，中断任务置 `FAILED` |
| **编排与终端** | `POST /api/orchestrator/start` | `StartOrchestratorRequest -> OrchestratorStateResponse` | 冻结配置对象传入槽位列表、预设、`auto_fix` 与超时阈值 |
| **编排与终端** | `POST /api/orchestrator/stop` | `— -> OrchestratorStateResponse` | 停止全部抢单协程并强杀所有活跃进程树 |
| **隔离区合并** | `GET /api/worktrees/{id}/diff` | `— -> WorktreeDiffResponse` | 对比创建时记录的 `base_commit`，过滤嫁接清单（保留 `/api/agents/{id}/diff` 别名） |
| **隔离区合并** | `POST /api/worktrees/{id}/merge` | `— -> MergeResult` | 先剥离嫁接 `.env*`/Junction 再提交并 `--no-ff` 合并；冲突自动 `merge --abort` 返 `409` |
| **隔离区合并** | `DELETE /api/worktrees/{id}` | `— -> RemoveWorktreeResponse` | 被未完成子任务依赖或运行中返 `409`；安全拆指针后退避移除，并置空关联任务 `worktree_id` |
| **安全网关** | `GET /api/approvals` | `— -> list[ApprovalRequest]` | 首屏与 WS 重连同步待决审批 |
| **安全网关** | `POST /api/approvals/{id}` | `ResolveApprovalRequest -> ApprovalRequest` | 支持任务级 `(task_id, action_type)` 免问缓存 |
| **安全网关** | `POST /api/policy/check` | `PolicyCheckRequest -> PolicyCheckResponse` | 外部 CLI Hook 专用（预设自动注入 `X-Harness-Client: cli-hook`），断连自动撤销挂起 |

---

## 6. 全模块体量与方法预算表（100% 受 `test_architecture.py` 自动门禁保护）

### 6.1 后端与脚本模块（单文件均 `<= 195 行`、单类公开方法均 `<= 5`、含 `self` 参数均 `<= 5`）

| 层级 | 文件路径 | 核心类 / 纯函数 | 类公开方法数 | 预估行数 |
| :--- | :--- | :--- | :---: | :---: |
| `scripts` | `scripts/verify.py` | 分阶段一键门禁 + Python/TS 行数（`<=250`）与公开方法数（`<=5`）扫描 | `0` | ~140 |
| `scripts` | `scripts/dev.py` | 注入 `~/.cargo/bin`、生成 Sidecar 占位文件、并行拉起前后端及退出清理 | `0` | ~130 |
| `scripts` | `scripts/build_sidecar.py` | 解析 `rustc -vV` 三元组，调用 PyInstaller 构建单文件 Sidecar | `0` | ~95 |
| `models` | `backend/models/schemas.py` | 枚举与不可变领域实体（含 `base_commit`, `depends_on`, `attempt_count`） | `0` | ~160 |
| `models` | `backend/models/requests.py` | 全量具名请求/响应模型与 `TaskPatch` | `0` | ~155 |
| `models` | `backend/models/ws.py` | 6 类 `WsEvent` 与 2 类 `TerminalClientFrame` 判别联合体 | `0` | ~90 |
| `models` | `backend/models/errors.py` | `ErrorCode(StrEnum)`、`ErrorResponse` 与 `HarnessError(Exception)` | `0` | ~38 |
| `db` | `backend/db/blackboard.py` | `BlackboardDB`：`create_task`, `list_tasks`, `claim_next_task`, `update_task`, `delete_task` | **`5`** | ~195 |
| `core` | `backend/core/events.py` | `EventBus`：`publish`, `subscribe` | **`2`** | ~65 |
| `core` | `backend/core/fs_browser.py` | 本地盘符与子目录安全枚举纯函数（捕获 `OSError`） | `0` | ~85 |
| `core` | `backend/core/git_ops.py` | Git 子进程、主仓定位、`--git-common-dir` 排除、快照提交、依赖拓扑与退避删除 | `0` | ~175 |
| `core` | `backend/core/worktree_diff.py` | 基于 `base_commit` 的增量 Diff 采集、未跟踪渲染与统计解析纯函数 | `0` | ~95 |
| `core` | `backend/core/worktree_env.py` | `.env*` 与 `node_modules` 嫁接清单写入、排除与安全拆解指针纯函数 | `0` | ~110 |
| `core` | `backend/core/worktree.py` | `WorktreeManager`：`inspect_repo`, `create_worktree`, `get_diff`, `merge_worktree`, `remove_worktree` | **`5`** | ~175 |
| `core` | `backend/core/task_logger.py` | 跨轮次带分隔横幅追加日志与清洗 ANSI 读取纯函数 | `0` | ~80 |
| `core` | `backend/core/policy_rules.py` | 隔离区内免打扰与越界/推送/系统高危分级纯函数 | `0` | ~115 |
| `core` | `backend/core/policy.py` | `PolicyProxy`：`request_approval`, `resolve_approval`, `list_pending`, `cancel_pending` | **`4`** | ~160 |
| `core` | `backend/core/line_guard.py` | `LineInputGuard`：`observe_output`, `observe_input`, `set_frozen`, `reset` | **`4`** | ~145 |
| `core` | `backend/core/presets.py` | `list_cli_presets` 体检、外部 `.harness/prompts/` 写入与 Hook 头生成 | `0` | ~140 |
| `core` | `backend/core/compressor.py` | ANSI 清洗与结果摘要提取纯函数 | `0` | ~75 |
| `core` | `backend/core/pty_adapter.py` | `_RawPtyProtocol` + 双平台适配器：`read`, `write`, `resize`, `terminate_tree`, `wait` | **`5`** | ~185 |
| `core` | `backend/core/terminal_hub.py` | `TerminalHub`：`subscribe`, `publish_output`, `route_input`, `resize`, `bind_runner` | **`5`** | ~165 |
| `core` | `backend/core/pty_runner.py` | `PtyRunner`（`start` 返回 `asyncio.Task[PtyRunResult]`）：`start`, `write_raw`, `resize`, `kill`, `state` | **`5`** | ~180 |
| `core` | `backend/core/task_executor.py` | 单任务执行闭环纯协程（父分支校验、1 轮 `auto_fix` 回炉、完成时快照提交） | `0` | ~145 |
| `core` | `backend/core/board.py` | `TaskBoardService`：`create_task`, `list_tasks`, `retry_task`, `delete_task`, `read_task_log` | **`5`** | ~145 |
| `core` | `backend/core/orchestrator.py` | `Orchestrator`：`start_all`, `stop_all`, `start_manual`, `kill_agent`, `snapshot` | **`5`** | ~160 |
| `core` | `backend/core/runtime.py` | `WorkspaceRuntime`（`AsyncExitStack` 托管）：`startup`, `shutdown`, `switch_workspace`, `workspace_info` | **`4`** | ~140 |
| `api` | `backend/api/security.py` | `verify_client_header` 与 `verify_ws_origin`（拒绝 `"null"`） | `0` | ~65 |
| `api` | `backend/api/deps.py` | `Annotated[..., Depends(...)]` 窄接口注入器 | `0` | ~55 |
| `api` | `backend/api/routes_workspace.py` | `/health`, `/workspace`, `/workspace/browse`, `/presets`, `/worktrees/*` | `0` | ~125 |
| `api` | `backend/api/routes_tasks.py` | `/tasks`, `/tasks/{id}/retry`, `DELETE /tasks/{id}`, `/tasks/{id}/log` | `0` | ~105 |
| `api` | `backend/api/routes_agents.py` | `/agents/*`, `/orchestrator/*`, `/approvals/*`, `/policy/check` | `0` | ~130 |
| `api` | `backend/api/ws.py` | `/ws/terminal/{id}`, `/ws/events` | `0` | ~115 |
| `entry` | `backend/main.py` | `create_app` + CORS（显式放行 `X-Harness-Client`）+ `--parent-pid` 看门狗 | `0` | ~135 |

### 6.2 前端模块（M3/M4 初始基线；严格归属 `types/services/hooks/components` 四目录）

- `types/`: `protocol.ts` (~190), `diff.ts` (~85)
- `services/`: `apiClient.ts` (~165), `wsClient.ts` (~135)
- `hooks/`: `useHarnessState.ts` (~175, 含单例关窗确认守卫), `useHarnessActions.ts` (~145), `useWorktreeDiff.ts` (~110), `useAgentTerminal.ts` (~150, 含智能 `Ctrl+C/V` 无重影拦截)
- `components/`: `StartupGuard.tsx` (~95), `Toolbar.tsx` (~165), `WorkspacePickerModal.tsx` (~125), `TaskBoard.tsx` (~170), `TaskFormModal.tsx` (~135), `DiffDrawer.tsx` (~175), `TerminalPane.tsx` (~135), `ApprovalModal.tsx` (~125)
- 入口：`App.tsx` + `main.tsx` (~115)

> 现状 250 行预算盘点与后续前端拆分演进（`WorkbenchShell`、`WorkspaceSwitcher`、`RunControlGroup`、`TerminalWorkspace`、`SlotTabBar`、`DiffFileSidebar`、`StatusDot`、`Icons` 等）见 [FRONTEND_REFACTOR_PLAN.md](./FRONTEND_REFACTOR_PLAN.md) 第 2.2 节与第 6 章。

---

## 7. 里程碑执行顺序与一键门禁

1. **✅ Milestone 0（规范完善、配置升级与架构门禁初始化）**：已完成（交付基线 `7807b14`）。修订规范与 `pyproject.toml`、升级 `biome.json` 至 Biome 2.x、创建 `.gitignore` / `README.md` / `scripts/verify.py` / `backend/tests/test_architecture.py`。
2. **✅ Milestone 1（数据看板、依赖链与环境嫁接隔离舱）**：已完成（交付基线 `7807b14`）。实现 `models/`、`db/`、`events.py`、`fs_browser.py`、`git_ops.py`、`worktree_env.py`、`worktree.py` 及单测。
3. **✅ Milestone 2（PTY、超时与 1 轮回炉编排、智能审批与 API）**：已完成（交付基线 `7807b14`）。实现剩余 `core/` 与 `api/`、`main.py` 及集成测试。
4. **✅ Milestone 3（React 19 + xterm.js + Biome 2.x 前端工作台）**：已完成（交付基线 `7807b14`）。实现前端四层模块并通过 `tsc`、`biome` 与 `vite build`。
5. **✅ Milestone 4（Tauri v2 桌面壳、关窗守卫与 Sidecar 全链路收官）**：已完成（交付基线 `7807b14`）。完成 `src-tauri/`、`scripts/dev.py`、`scripts/build_sidecar.py` 与多轮安全/生命周期复审加固。
6. **⏭️ 后续阶段 · 前端体验、双主题与右侧只读检视重构（Phase 0–5，待实施）**：保持零业务 Rust 与零 SQLite/WS 契约改动，Phase 0–4 围绕窄窗适配、预设/编排态一致性、Dark/Light/System 三态主题与 `xterm.js` 联动、工作区/Agent 树自由展开与原地重命名、快捷键及统一右侧面板推进；Phase 5 放开最小只读工作区文件接口并补全右侧文件树预览，详见 [FRONTEND_REFACTOR_PLAN.md](./FRONTEND_REFACTOR_PLAN.md)（Owner 已锁定 D1 修订 + D2–D8）。
