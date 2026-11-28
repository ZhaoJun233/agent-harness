# SPEC.md — Zero-Business-Rust Tauri + Python Multi-Agent Harness 技术规格书

> **权威专题文档导航**（基线 `main @ 1983475`）：
> - **业务规则与流程**：[BUSINESS.md](./BUSINESS.md)
> - **系统与分层架构**：[ARCHITECTURE.md](./ARCHITECTURE.md)
> - **REST / WS / 模型契约**：[API.md](./API.md)
> - **编码与结构红线**：[CLEAN_CODE.md](./CLEAN_CODE.md)
> - **开发、打包与运维 Runbook**：[OPERATIONS.md](../operations/OPERATIONS.md)

## 1. 系统分层架构与目标目录结构

```mermaid
flowchart TB
    subgraph Shell["src-tauri & scripts/ (Zero-Business-Rust Wrapper)"]
        Scripts["scripts/verify.py, dev.py, dev_probe.py, win_job.py, build_sidecar.py, check_ts_budgets.mjs"]
        Tauri["tauri.conf.json + capabilities + lib.rs (ShellExt sidecar only)"]
    end

    subgraph FE["frontend/src (React 19 + Strict TS + Tailwind v4 + Biome 2.x)"]
        direction TB
        Comp["components/ (WorkbenchShell, Toolbar, WorkspaceSidebar, WorkspaceTree, AgentTreeRow, TaskBoard, TerminalWorkspace, RightInspectorPanel, FilePreviewPane, StartupGuard, ApprovalModal 等)"]
        Hooks["hooks/ (useHarnessState, useHarnessSync, snapshotSync, useHarnessActions, useAgentTerminal, useWorktreeDiff, useWorkspaceFiles, useThemePreference 等)"]
        Svc["services/ (apiClient.ts, apiErrors.ts, wsClient.ts)"]
        Types["types/ (protocol.ts, requests.ts, diff.ts, diffPath.ts, statusMeta.ts, terminalThemes.ts, markdownPreview.ts)"]
        Comp --> Hooks --> Svc --> Types
    end

    subgraph BE["backend/ (Python 3.12+ + FastAPI + aiosqlite WAL + PTY)"]
        direction TB
        API["api/ (security, deps, listener, watchdog, routes_workspace, routes_tasks, routes_agents, ws)"]
        Core["core/ (runtime, slot_registry, board, orchestrator, task_executor, exec_gate, terminal_hub, pty_runner, worktree*, teardown_pointers, policy*, line_guard, fs_browser, workspace_files 等)"]
        DB["db/ (blackboard.py, schema.py - isolation_level=None + asyncio.Lock + json_each)"]
        Models["models/ (schemas.py, requests.py, ws.py, errors.py)"]
        API --> Core --> DB --> Models
    end

    Shell -. "dev: scripts/dev.py | prod: --parent-pid watchdog" .-> BE
    Svc == "127.0.0.1:18420 (App Fingerprint + X-Harness-Client + Non-Null Origin)" ==> API
```

```text
agent-harness/
├── AGENTS.md / README.md
├── docs/                        # README.md 总索引；specs/、plans/、design/、operations/
├── scripts/
│   ├── verify.py                # 跨阶段一键门禁 + AST/TS 行数(<=250)与公开方法数(<=5)扫描
│   ├── check_ts_budgets.mjs     # TypeScript AST 预算扫描
│   ├── dev.py / dev_probe.py    # 注入 ~/.cargo/bin、生成 Sidecar 占位并拉起开发态
│   ├── win_job.py               # Windows Job Object 进程树托管
│   └── build_sidecar.py         # 解析 rustc -vV target triple 并调用 PyInstaller 打包
├── src-tauri/
│   ├── tauri.conf.json          # 窗口尺寸与 externalBin Sidecar 声明
│   ├── capabilities/default.json # 显式授予 core:window:allow-close 与 allow-destroy
│   └── src/lib.rs               # 仅生产态通过 ShellExt 托管 --parent-pid Python Sidecar
├── backend/
│   ├── pyproject.toml
│   ├── main.py                  # create_app 工厂 + CORS 白名单 + --parent-pid 看门狗
│   ├── models/                  # schemas.py, requests.py, ws.py, errors.py
│   ├── db/                      # blackboard.py, schema.py (aiosqlite WAL + BEGIN IMMEDIATE)
│   ├── core/                    # runtime, slot_registry, board, orchestrator, task_executor,
│   │                            # exec_gate, terminal_hub, pty_runner, pty_adapter, worktree*,
│   │                            # teardown_pointers, env_manifest, git_ops, fs_browser,
│   │                            # workspace_files, task_logger, policy*, line_guard, presets,
│   │                            # compressor, events, recent_store, workspace_lock, local_endpoint
│   ├── api/                     # security, deps, listener, watchdog, routes_workspace,
│   │                            # routes_tasks, routes_agents, ws
│   └── tests/                   # test_architecture*.py 及各子系统单测与安全回归测试
└── frontend/
    ├── package.json / tsconfig*.json / biome.json
    └── src/
        ├── types/               # protocol.ts, requests.ts, diff.ts, diffPath.ts, statusMeta.ts, terminalThemes.ts, markdownPreview.ts
        ├── services/            # apiClient.ts, apiErrors.ts, wsClient.ts
        ├── hooks/               # 17 个状态同步、终端保活、快捷键、主题、Diff 与只读文件预览 Hook
        └── components/          # WorkbenchShell, Toolbar, WorkspaceSidebar, TerminalWorkspace, RightInspectorPanel 等
```

## 2. 前后端 1:1 共享数据契约 (`backend/models/` ⇄ `frontend/src/types/protocol.ts`)

- **映射准则**：所有模型启用只读约束（Python `ConfigDict(frozen=True)`，TS `readonly` / Zod `.readonly()`）；后端响应 `T | None` 映射前端 `z.<type>().nullable()`，可选请求字段后端默认 `= None`、前端用 `.nullish()`；判别联合内层各分支保持裸 `z.object({...})`，统一在外层调用 `z.discriminatedUnion("type", [...]).readonly()`；领域异常 `HarnessError` 统一序列化为 `ErrorResponse(code: ErrorCode, message: str)`。
- **核心枚举**：
  - `TaskStatus`: `"PENDING" | "RUNNING" | "WAITING_APPROVAL" | "VERIFYING" | "COMPLETED" | "FAILED"`（强杀运行中任务归入 `"FAILED"` 以支持一键 `retry`）
  - `AgentStatus`: `"IDLE" | "RUNNING" | "WAITING_APPROVAL" | "VERIFYING" | "STOPPED" | "FAILED"`
  - `RiskLevel`: `"SAFE" | "REQUIRES_APPROVAL" | "BLOCKED"`
  - `CliPresetId`: `"claude" | "codex" | "gemini" | "shell" | "custom"`
- **核心实体字段摘要**：
  - `TaskSpec`: `task_id: str`, `title: str`, `prompt: str`, `verify_cmd: str | None = None`, `depends_on: tuple[str, ...] = ()`, `status: TaskStatus = "PENDING"`, `assigned_agent_id: str | None = None`, `worktree_id: str | None = None`, `worktree_path: str | None = None`, `base_commit: str | None = None`, `snapshot_commit: str | None = None`, `attempt_count: int = 0`, `summary_result: str | None = None`, `created_at: str`, `updated_at: str`
  - `AgentSlotState`: `agent_id: str`, `status: AgentStatus`, `pid: int | None = None`, `current_task_id: str | None = None`, `preset_id: CliPresetId = "shell"`, `worktree_id: str | None = None`, `worktree_path: str | None = None`, `last_error: str | None = None`
  - `ApprovalRequest`: `request_id: str`, `agent_id: str`, `task_id: str | None = None`, `action_type: str`, `command: str`, `cwd: str`, `reason: str`, `approved: bool | None = None`, `allow_task_similar: bool = False`, `created_at: str`
  - `WorkspaceInfo`: `repo_root: str`, `branch: str | None = None`, `head_commit: str | None = None`, `is_git_repo: bool`, `recent_workspaces: tuple[str, ...] = ()`
  - `CliPresetStatus`: `preset_id: CliPresetId`, `label: str`, `executable: str`, `available: bool`, `resolved_path: str | None`
  - `HealthResponse`: `status: Literal["ok"] = "ok"`, `app: Literal["agent-harness"] = "agent-harness"`, `workspace: WorkspaceInfo`, `active_agents: int = 0`, `parent_pid: int | None = None`
  - **Phase 5 只读扩展文件契约（已于 `b3a93f5` / `1983475` 启用）**：
    - `WorkspaceFileEntry`: `name: str`, `rel_path: str`, `is_dir: bool`, `size: int = 0`, `is_sensitive: bool = False`, `is_ignored: bool = False`
    - `WorkspaceFilesResponse`: `root_label: str`, `worktree_id: str | None = None`, `current_rel_path: str = ""`, `entries: tuple[WorkspaceFileEntry, ...] = ()`
    - `WorkspaceFilePreviewResponse`: `rel_path: str`, `worktree_id: str | None = None`, `size: int`, `line_count: int`, `is_binary: bool = False`, `redacted: bool = False`, `truncated: bool = False`, `language_hint: str`, `content: str | None = None`
- **WebSocket 协议**：
  - `WS /ws/terminal/{agent_id}`：服务端推送 UTF-8 终端输出文本流（含 ANSI 序列）；前端发送 JSON 控制帧 `{"type": "input", "data": str}` 或 `{"type": "resize", "cols": int, "rows": int}`。
  - `WS /ws/events`（6 类判别联合事件）：
    1. `{"type": "agent_status", "payload": AgentSlotState}`
    2. `{"type": "task_updated", "payload": TaskSpec}`
    3. `{"type": "task_deleted", "payload": {"task_id": str}}`
    4. `{"type": "approval_required", "payload": ApprovalRequest}`
    5. `{"type": "approval_resolved", "payload": ApprovalRequest}`
    6. `{"type": "workspace_changed", "payload": WorkspaceInfo}`

## 3. HTTP REST 路由与核心子系统规范

### 3.1 HTTP REST 路由全表（除 `/api/health` 外全量校验 `X-Harness-Client`，详情见 [API.md](./API.md)）

| 域 | 方法与路径 | 请求 / 响应模型 | 关键边界保障 |
| :--- | :--- | :--- | :--- |
| 系统与目录 | `GET /api/health` | `— -> HealthResponse` | 免头公开返回 `app: "agent-harness"`、`workspace`、`active_agents`、`parent_pid` |
| 系统与目录 | `GET /api/workspace/browse` | `?path=... -> DirectoryBrowseResponse` | `scandir` 捕获 `OSError` 跳过无权限系统目录，标记 `.git` 目录 |
| 系统与目录 | `GET /api/workspace/files` | `?path=<rel>&worktree_id=<opt> -> WorkspaceFilesResponse` | **Phase 5 只读扩展**：`resolve()` 防越界/防 symlink 逃逸；单层懒加载目录，折叠/弱化 `.git`/`node_modules`/`.harness` |
| 系统与目录 | `GET /api/workspace/file` | `?path=<rel>&worktree_id=<opt> -> WorkspaceFilePreviewResponse` | **Phase 5 只读扩展**：符号链接环返 `404`；请求名及解析目标名命中 `.env*`/`*.pem`/`*.key` 返 `redacted: true`；限 256KB / 2000 行 |
| 系统与目录 | `POST /api/workspace` | `SwitchWorkspaceRequest -> WorkspaceInfo` | 有活跃进程或编排运行中返 `409`；写入 `--git-common-dir/info/exclude` |
| 系统与目录 | `GET /api/presets` | `— -> list[CliPresetStatus]` | 清洗环境后 `shutil.which` 探测本机 CLI 可用状态与路径 |
| 任务看板 | `GET /api/tasks` | `— -> list[TaskSpec]` | 返回含 `depends_on`、`attempt_count`、`worktree_id` 的任务列表 |
| 任务看板 | `POST /api/tasks` | `CreateTaskRequest -> TaskSpec` | 校验前置任务存在性（服务端分配 UUID 防环路），广播 `task_updated` |
| 任务看板 | `POST /api/tasks/{id}/retry` | `RetryTaskRequest -> TaskSpec` | 仅限 `FAILED` 任务；安全清理旧重名隔离区后重排 `PENDING` |
| 任务看板 | `DELETE /api/tasks/{id}` | `— -> DeleteTaskResponse` | 运行中或被未完成子任务依赖返 `409`；清理日志与隔离区并广播 `task_deleted` |
| 任务看板 | `GET /api/tasks/{id}/log` | `— -> TaskLogResponse` | 读取 `.harness/logs/<id>.log` 并清洗 ANSI 控制符返回 |
| 编排与终端 | `GET /api/agents` | `— -> AgentsSnapshotResponse` | 返回 `orchestrator_running`、`auto_fix_enabled` 与槽位列表 |
| 编排与终端 | `POST /api/agents/{id}/start` | `StartAgentRequest -> AgentSlotState` | `BLOCKED` 返 `403`；需审批则立返 `WAITING_APPROVAL` 后台挂起 |
| 编排与终端 | `POST /api/agents/{id}/kill` | `— -> KillAgentResponse` | 连带强杀主 PTY 与验收子进程树，清空免问缓存，中断任务置 `FAILED` |
| 编排与终端 | `POST /api/orchestrator/start` | `StartOrchestratorRequest -> OrchestratorStateResponse` | 冻结配置传入槽位、预设、`auto_fix` 及任务/验收超时秒数 |
| 编排与终端 | `POST /api/orchestrator/stop` | `— -> OrchestratorStateResponse` | 停止全部抢单协程并强杀所有活跃进程树 |
| 隔离区合并 | `GET /api/worktrees/{id}/diff` | `— -> WorktreeDiffResponse` | 对比 `base_commit` 并过滤嫁接清单（保留 `/api/agents/{id}/diff` 兼容别名） |
| 隔离区合并 | `POST /api/worktrees/{id}/merge` | `— -> MergeResult` | 先剥离嫁接 `.env*`/Junction 再提交并 `--no-ff` 合并；冲突 `merge --abort` 返 `409` |
| 隔离区合并 | `DELETE /api/worktrees/{id}` | `— -> RemoveWorktreeResponse` | 被未完成子任务依赖或运行中返 `409`；先拆指针再删目录，置空任务 `worktree_id` |
| 安全网关 | `GET /api/approvals` | `— -> list[ApprovalRequest]` | 首屏与 WS 重连拉取待决审批列表 |
| 安全网关 | `POST /api/approvals/{id}` | `ResolveApprovalRequest -> ApprovalRequest` | 支持任务级 `(task_id, action_type)` 免问缓存 |
| 安全网关 | `POST /api/policy/check` | `PolicyCheckRequest -> PolicyCheckResponse` | 外部 CLI Hook 专用（`X-Harness-Client: cli-hook`），客户端断连自动撤销挂起 |

### 3.2 共享状态总线 (`backend/db/blackboard.py`)
- 连接初始化执行 `PRAGMA journal_mode=WAL;`、`PRAGMA busy_timeout=5000;`、`PRAGMA synchronous=NORMAL;`，采用 `isolation_level=None` + 显式 `asyncio.Lock` 串行写事务。
- `claim_next_task` 使用 `BEGIN IMMEDIATE` 事务结合 SQLite `json_each` 校验全部 `depends_on` 父任务均为 `COMPLETED` 后原子抢单。

### 3.3 隔离舱与环境嫁接 (`worktree.py` / `worktree_env.py` / `git_ops.py`)
- 隔离路径固定为 `<repo_root>/.harness/worktrees/<id>`，分支名 `harness/<id>`，创建时记录 `base_commit`（单父分支未合并时继承父快照提交实现分支接力；多未合并父分支暂缓抢单）。
- 自动嫁接主仓库 `node_modules`（Windows Junction / POSIX Symlink）与 `.env*`，清单写入 `.harness/env-links/<id>.json` 并注册至 `--git-common-dir/info/exclude`。

### 3.4 跨平台 PTY、超时保护、自动回炉与安全网关 (`core/`)
- `PtyAdapter` 统一封装 `ptyprocess` 与 `pywinpty`；`PtyRunner` 与 `task_executor` 实施单任务及验收独立 `asyncio.timeout`，超时强杀整棵子进程树。
- **Verify-on-Stop & 1 轮回炉**：主进程退 `0` 后执行 `verify_cmd`；若验收失败且开启 `auto_fix`，单次领取会话内将报错喂回原隔离舱自动自修最多 1 轮；跨轮次输出以分隔横幅落盘 `.harness/logs/<task_id>.log`。
- **安全分级**：隔离舱内常规删改判 `SAFE`；越界访问、`git push`、外网敏感传输判 `REQUIRES_APPROVAL`（任务级免问缓存终态清空，手动终端禁用免问勾选）；系统破坏命令判 `BLOCKED`。

## 4. 前端工作台交互规范 (`frontend/src/`)
- **双主题与自适应终端（Dark / Light / System 三态主题，已于 `7a8bd05` 交付）**：首屏通过 `StartupGuard` 核验 `app: "agent-harness"` 身份指纹并支持离线超时故障分层；支持「深色（暖炭黑）/ 浅色（暖纸白）/ 跟随系统」三态无闪烁切换，`xterm.js` 配色自动联动并附带「终端始终保持深色」偏好开关；顶栏整合单一 `WorkspaceSwitcher`、CLI 绿灯体检、`自动回炉`、分屏与 `全部启动/停止`。
- **左侧可折叠工作区树、Agent 重命名与任务队列**：保持单活跃仓库热切后端不变，左侧栏支持折叠/调宽（`240px–420px`）并分为「工作区与 Agent 树（支持工作区及各 `agent-N` 节点自由展开/折叠、快速筛选、右键菜单与双击/`F2`/CJK IME 安全防误触原地重命名）」与「可折叠任务队列（前置依赖、取消删除、一键重试、`tabular-nums` 统计）」两大区块。
- **右侧 Orca 式统一多标签检视面板（`RightInspectorPanel`）**：支持折叠与左缘调宽（`320px–680px`），集成「文件预览」（主仓库/Agent Worktree 只读切换、行号、Markdown 安全预览、敏感/大文件拦截、复制路径与一键插入当前聚焦终端）、「变更 Diff」（`A/M/D/R` 角标与目标分支合并摘要）与「运行日志」三标签。
- **1~4 分屏真终端、全局快捷键与关窗守卫**：支持宽屏分屏/单窗格展开与窄屏槽位标签页（CSS `hidden + inert` PTY 保活）、字号缩放（`11–16px`）、智能 `Ctrl+C/V`、全局快捷键（`Ctrl/Cmd+B` 折叠左栏、`Ctrl/Cmd+J` 折叠右栏、`Ctrl/Cmd+Shift+L` 切换主题、`F2` 重命名、`Esc` 收起）及单例关窗二次确认守卫。

## 5. 里程碑执行与验收标准（Milestone 0–4）
- **Milestone 0**：完成三份规范、`pyproject.toml`、Biome 2.x 配置、`.gitignore`、`README.md`、`scripts/verify.py` 与 `backend/tests/test_architecture.py`，初始化 `git init -b main` 并跑通 `uv run --project backend python scripts/verify.py` 提交基线。
- **Milestone 1**：实现 `models/`、`db/blackboard.py`、`events.py`、`fs_browser.py`、`git_ops.py`、`worktree_env.py`、`worktree.py` 及单测，跑通 `verify.py` 后提交。
- **Milestone 2**：实现剩余全部 `core/`、`api/`、`backend/main.py` 及 API/WS/PTY 集成测试，跑通 `verify.py` 后提交。
- **Milestone 3**：实现 `frontend/` 四层全部模块，通过 `tsc --noEmit`、`biome check src`、`pnpm build` 与 `verify.py` 后提交。
- **Milestone 4**：完成 `src-tauri/`（含窗口关闭权限与生产态 `ShellExt` Sidecar 托管）、`scripts/dev.py`、`scripts/build_sidecar.py`，跑通全栈 `verify.py`（含 `cargo check`）完成最终交付。
