# SPEC.md — Zero-Business-Rust Tauri + Python Multi-Agent Harness 技术规格书

> **专题文档导航**：
> - **业务规则与流程**：[BUSINESS.md](./BUSINESS.md)
> - **系统与分层架构**：[ARCHITECTURE.md](./ARCHITECTURE.md)
> - **REST / WS / 模型契约**：[API.md](./API.md)
> - **编码与结构红线**：[CLEAN_CODE.md](./CLEAN_CODE.md)
> - **开发、打包与运维 Runbook**：[OPERATIONS.md](../operations/OPERATIONS.md)

## 1. 系统分层架构与目标目录结构

```mermaid
flowchart TB
    subgraph Shell["src-tauri & scripts/ (Zero-Business-Rust Wrapper)"]
        Scripts["scripts/verify.py, dev.py, dev_probe.py, build_sidecar.py, check_ts_budgets.mjs"]
        Tauri["tauri.conf.json + capabilities + lib.rs (ShellExt sidecar only)"]
    end

    subgraph FE["frontend/src (React 19 + Strict TS + Tailwind v4 + Biome 2.x)"]
        direction TB
        Comp["components/ (WorkbenchShell, Toolbar, BackgroundApprovalBanner, WorkspaceSidebar, WorkspaceTree, AgentTreeRow, TaskBoard, TerminalWorkspace, RightInspectorPanel, CodeEditorPane, PreviewBrowserTab, FilePreviewPane, StartupGuard, ApprovalModal 等)"]
        Hooks["hooks/ (useMultiWorkspaceState, useHarnessState, useHarnessSync, snapshotSync, useHarnessActions, useCodeEditor, usePreviewSession, usePreviewBridge, useAgentTerminal, useWorktreeDiff, useWorkspaceFiles, useThemePreference 等)"]
        Svc["services/ (apiTransport.ts, apiClient.ts, previewApi.ts, apiErrors.ts, wsClient.ts)"]
        Types["types/ (protocol.ts, requests.ts, workspaces.ts, workspaceFiles.ts, editorThemes.ts, designMode.ts, designModeSchemas.ts, diff.ts, diffPath.ts, statusMeta.ts, terminalThemes.ts, markdownPreview.ts)"]
        Comp --> Hooks --> Svc --> Types
    end

    subgraph BE["backend/ (Python 3.12+ + FastAPI + aiosqlite WAL + PTY)"]
        direction TB
        API["api/ (security, deps, listener, watchdog, routes_workspaces, routes_workspace, routes_tasks, routes_agents, routes_preview, ws)"]
        Core["core/ (workspace_registry, workspace_session, slot_registry, board, orchestrator, task_executor, exec_gate, terminal_hub, pty_runner, worktree*, teardown_pointers, policy*, line_guard, fs_browser, workspace_files, workspace_file_write, preview_*, cdp_* 等)"]
        DB["db/ (blackboard.py, schema.py - isolation_level=None + asyncio.Lock + json_each)"]
        Models["models/ (schemas.py, requests.py, workspaces.py, files.py, preview.py, design_assets.py, ws.py, errors.py)"]
        API --> Core --> DB --> Models
    end

    Shell -. "dev: scripts/dev.py | prod: --parent-pid watchdog" .-> BE
    Svc == "127.0.0.1:18420 (App Fingerprint + X-Harness-Client + Non-Null Origin)" ==> API
```

```text
agent-harness/
├── README.md
├── docs/                        # README.md 总索引；specs/、operations/
├── scripts/
│   ├── verify.py                # 跨阶段一键门禁 + AST/TS 行数(<=250)与公开方法数(<=5)扫描
│   ├── check_ts_budgets.mjs     # TypeScript AST 预算扫描
│   ├── dev.py / dev_probe.py    # 注入 ~/.cargo/bin、生成 Sidecar 占位并拉起开发态
│   └── build_sidecar.py         # 解析 rustc -vV target triple 并调用 PyInstaller 打包
├── src-tauri/
│   ├── tauri.conf.json          # 窗口尺寸与 externalBin Sidecar 声明
│   ├── capabilities/default.json # 显式授予 core:window:allow-close 与 allow-destroy
│   └── src/lib.rs               # 仅生产态通过 ShellExt 托管 --parent-pid Python Sidecar
├── backend/
│   ├── core/win_job.py          # 开发启动器与 CDP 共享的 Windows Job Object
│   ├── pyproject.toml
│   ├── main.py                  # create_app 工厂 + CORS 白名单 + --parent-pid 看门狗
│   ├── models/                  # schemas.py, requests.py, workspaces.py, files.py, preview.py, design_assets.py, ws.py, errors.py
│   ├── db/                      # blackboard.py, schema.py (aiosqlite WAL + BEGIN IMMEDIATE)
│   ├── core/                    # workspace_registry, workspace_queries, workspace_session, workspace_metadata,
│   │                            # open_workspaces_store, runtime, runtime_guard, slot_registry, board, orchestrator,
│   │                            # task_executor, task_design_assets, exec_gate, manual_runner, lifecycle_guard,
│   │                            # terminal_hub, pty_runner, pty_adapter, pty_stream, worktree*, teardown_pointers,
│   │                            # env_manifest, git_ops, fs_browser, workspace_files, workspace_file_write,
│   │                            # preview_*, design_note_service, design_terminal_prompt, cdp_*, task_logger,
│   │                            # policy*, line_guard, presets, compressor, events, recent_store, workspace_lock,
│   │                            # local_endpoint
│   ├── api/                     # security, deps, listener, watchdog, routes_workspaces, routes_workspace,
│   │                            # routes_tasks, routes_agents, routes_preview, ws
│   └── tests/                   # test_architecture*.py 及各子系统单测与安全回归测试
└── frontend/
    ├── package.json / tsconfig*.json / biome.json
    └── src/
        ├── types/               # protocol.ts, requests.ts, workspaces.ts, workspaceFiles.ts, editorThemes.ts, designMode*.ts, diff*.ts, shellPath.ts, statusMeta.ts, terminalThemes.ts, markdownPreview.ts
        ├── services/            # apiTransport.ts, apiClient.ts, previewApi.ts, apiErrors.ts, wsClient.ts
        ├── hooks/               # 42 个多仓状态同步、v2 布局迁移与拖拽缩放（useSplitResize/terminalSplitLayout）、版本化元数据、按仓代码编辑、页面预览、终端保活、快捷键、主题、Diff 与文件树 Hook/状态模块
        └── components/          # 56 个纯 UI 组件（WorkbenchShell, WorkbenchMainArea, EmptyWorkbenchCanvas, SplitSash, Toolbar, AppearanceMenu, WorkspaceSidebar, TerminalSplitGrid, TerminalClosePopover, RightInspectorPanel, CodeEditorPane, PreviewBrowserTab, PreviewFreeformHandle, DesignSelectionMeta 等）
```

## 2. 前后端 1:1 共享数据契约 (`backend/models/` ⇄ `frontend/src/types/protocol.ts`)

- **映射准则**：所有模型启用只读约束（Python `ConfigDict(frozen=True)`，TS `readonly` / Zod `.readonly()`）；后端响应 `T | None` 映射前端 `z.<type>().nullable()`，可选请求字段后端默认 `= None`、前端用 `.nullish()`；判别联合内层各分支保持裸 `z.object({...})`，统一在外层调用 `z.discriminatedUnion("type", [...]).readonly()`；领域异常 `HarnessError` 统一序列化为 `ErrorResponse(code: ErrorCode, message: str)`。
- **核心枚举**：
  - `TaskStatus`: `"PENDING" | "RUNNING" | "WAITING_APPROVAL" | "VERIFYING" | "COMPLETED" | "FAILED"`（强杀运行中任务归入 `"FAILED"` 以支持一键 `retry`）
  - `AgentStatus`: `"IDLE" | "RUNNING" | "WAITING_APPROVAL" | "VERIFYING" | "STOPPED" | "FAILED"`
  - `RiskLevel`: `"SAFE" | "REQUIRES_APPROVAL" | "BLOCKED"`
  - `CliPresetId`: `"claude" | "codex" | "gemini" | "shell" | "custom"`
- **核心实体字段摘要**：
  - `TaskSpec`: `task_id: str`, `title: str`, `prompt: str`, `design_assets: DesignAssets | None = None`, `verify_cmd: str | None = None`, `depends_on: tuple[str, ...] = ()`, `status: TaskStatus = "PENDING"`, `assigned_agent_id: str | None = None`, `worktree_id: str | None = None`, `worktree_path: str | None = None`, `base_commit: str | None = None`, `snapshot_commit: str | None = None`, `attempt_count: int = 0`, `summary_result: str | None = None`, `created_at: str`, `updated_at: str`
  - `AgentSlotState`: `agent_id: str`, `status: AgentStatus`, `pid: int | None = None`, `current_task_id: str | None = None`, `preset_id: CliPresetId = "shell"`, `worktree_id: str | None = None`, `worktree_path: str | None = None`, `last_error: str | None = None`
  - `ApprovalRequest`: `request_id: str`, `agent_id: str`, `task_id: str | None = None`, `action_type: str`, `command: str`, `cwd: str`, `reason: str`, `approved: bool | None = None`, `allow_task_similar: bool = False`, `created_at: str`
  - `GitMetadataVersion`: `instance: str`（32 位小写十六进制）, `mount: int`（`1..2^53-1`）, `sequence: int`（`1..2^53-1`）
  - `WorkspaceInfo`: `workspace_id: str`, `repo_root: str`, `branch: str | None = None`, `head_commit: str | None = None`, `is_git_repo: bool`, `metadata_version: GitMetadataVersion | None = None`, `recent_workspaces: tuple[str, ...] = ()`
  - `WorkspaceSummary` & `WorkspacesSnapshotResponse`: 汇总多仓常驻状态（`revision`、`workspaces`（每项含可选 `metadata_version`）、`active_workspace_id`、`recent_workspaces`）
  - `CliPresetStatus`: `preset_id: CliPresetId`, `label: str`, `executable: str`, `available: bool`, `resolved_path: str | None`
  - `HealthResponse`: `status: Literal["ok"] = "ok"`, `app: Literal["agent-harness"] = "agent-harness"`, `workspaces_count: int = 0`, `total_active_agents: int = 0`, `active_workspace_id: str | None = None`, `active_workspace: WorkspaceInfo | None = None`, `parent_pid: int | None = None`
  - **受控文件读写与页面预览契约**：
    - `WorkspaceFileEntry`: `name: str`, `rel_path: str`, `is_dir: bool`, `size: int = 0`, `is_sensitive: bool = False`, `is_ignored: bool = False`
    - `WorkspaceFilesResponse`: `root_label: str`, `worktree_id: str | None = None`, `current_rel_path: str = ""`, `entries: tuple[WorkspaceFileEntry, ...] = ()`
    - `WorkspaceFilePreviewResponse`: `rel_path: str`, `worktree_id: str | None = None`, `size: int`, `line_count: int`, `is_binary: bool = False`, `redacted: bool = False`, `truncated: bool = False`, `language_hint: str`, `content: str | None = None`, `etag: str | None = None`, `mtime_ns: int | None = None`, `editable: bool = False`, `readonly_reason: str | None = None`
    - `WriteWorkspaceFileRequest` / `WriteWorkspaceFileResponse`: 安全乐观锁写盘契约（`path`, `worktree_id`, `content`, `expected_etag`, `force_overwrite` -> `rel_path`, `worktree_id`, `size`, `line_count`, `etag`, `mtime_ns`）
    - `DesignAssets` / `PreviewSessionInfo` / `PreviewPortsResponse` / `CdpStatusResponse` / `CreateDesignNoteRequest` / `DesignNoteResponse`：显式任务设计附件、本机回环预览代理会话、端口探测、按需本机 Edge/Chrome CDP 状态与 Design Mode 批注落盘契约（逐字段定义见 [API.md](./API.md)）
- **WebSocket 协议**：
  - `WS /ws/terminal/{workspace_id}/{agent_id}`：按仓库与槽位双键路由，服务端推送 UTF-8 终端输出文本流（含 ANSI 序列）；前端发送 JSON 控制帧 `{"type": "input", "data": str}` 或 `{"type": "resize", "cols": int, "rows": int}`。
  - `WS /ws/events`（7 类判别联合事件，6 类业务事件均携带 `workspace_id: str`）：
    1. `{"type": "agent_status", "workspace_id": str, "payload": AgentSlotState}`
    2. `{"type": "task_updated", "workspace_id": str, "payload": TaskSpec}`
    3. `{"type": "task_deleted", "workspace_id": str, "payload": {"task_id": str}}`
    4. `{"type": "approval_required", "workspace_id": str, "payload": ApprovalRequest}`
    5. `{"type": "approval_resolved", "workspace_id": str, "payload": ApprovalRequest}`
    6. `{"type": "workspace_changed", "workspace_id": str, "payload": WorkspaceInfo}`
    7. `{"type": "workspaces_changed", "payload": WorkspacesSnapshotResponse}`

## 3. HTTP REST 路由与核心子系统规范

### 3.1 HTTP REST 路由全表（除 `/api/health` 外全量校验 `X-Harness-Client`，详情见 [API.md](./API.md)）

| 域 | 方法与路径 | 请求 / 响应模型 | 关键边界保障 |
| :--- | :--- | :--- | :--- |
| 系统与工作区 | `GET /api/health` | `— -> HealthResponse` | 免头公开返回 `app: "agent-harness"`、`workspaces_count`、`total_active_agents`、`active_workspace`、`parent_pid` |
| 系统与工作区 | `GET /api/workspace/browse` | `?path=... -> DirectoryBrowseResponse` | `scandir` 捕获 `OSError` 跳过无权限系统目录，标记 `.git` 目录 |
| 系统与工作区 | `GET /api/presets` | `— -> list[CliPresetStatus]` | 清洗环境后 `shutil.which` 探测本机 CLI 可用状态与路径 |
| 系统与工作区 | `GET/POST /api/workspaces` | `OpenWorkspaceRequest -> WorkspacesSnapshotResponse` | 列表/挂载常驻仓库（上限 `8` 仓），写入 `--git-common-dir/info/exclude` 并持久化 `open_workspaces.json` |
| 系统与工作区 | `POST /api/workspaces/{ws_id}/focus` | `— -> WorkspacesSnapshotResponse` | 自由切换聚焦仓库（其他仓有活跃 Agent 时亦不阻塞） |
| 系统与工作区 | `DELETE /api/workspaces/{ws_id}` | `— -> CloseWorkspaceResponse` | 仅该仓自身活跃时返 `409`；独立排空该仓并卸载释放锁与数据库，零影响其他仓 |
| 受控文件 | `GET /api/workspaces/{ws_id}/files` | `?path=<rel>&worktree_id=<opt> -> WorkspaceFilesResponse` | **文件树**：`resolve()` 防越界/防 symlink 逃逸；单层懒加载目录，折叠/弱化 `.git`/`node_modules`/`.harness` |
| 受控文件 | `GET /api/workspaces/{ws_id}/file` | `?path=<rel>&worktree_id=<opt> -> WorkspaceFilePreviewResponse` | **文件读取**：符号链接环返 `404`；请求名及解析目标名命中 `.env*`/`*.pem`/`*.key` 返 `redacted: true`；限 512KB / 5000 行，附带 `etag` 与 `editable` |
| 受控文件 | `PUT /api/workspaces/{ws_id}/file` | `WriteWorkspaceFileRequest -> WriteWorkspaceFileResponse` | **安全写入**：仅覆写已有常规文本文件，阻断 `.git`/`.harness`/敏感/symlink/只读/嫁接文件（`403`），校验 `expected_etag`（`409`），`os.replace` 原子落盘 |
| 任务看板 | `GET/POST /api/workspaces/{ws_id}/tasks` | `CreateTaskRequest -> TaskSpec` | 返回或创建任务（服务端分配 UUID 防环路），广播带 `workspace_id` 的 `task_updated` |
| 任务看板 | `POST /api/workspaces/{ws_id}/tasks/{id}/retry` | `RetryTaskRequest -> TaskSpec` | 仅限 `FAILED` 任务；安全清理旧重名隔离区后重排 `PENDING` |
| 任务看板 | `DELETE /api/workspaces/{ws_id}/tasks/{id}` | `— -> DeleteTaskResponse` | 运行中或被未完成子任务依赖返 `409`；清理日志与隔离区并广播 `task_deleted` |
| 任务看板 | `GET /api/workspaces/{ws_id}/tasks/{id}/log` | `— -> TaskLogResponse` | 读取 `.harness/logs/<id>.log` 并清洗 ANSI 控制符返回 |
| 编排与终端 | `GET /api/workspaces/{ws_id}/agents` | `— -> AgentsSnapshotResponse` | 返回该仓 `orchestrator_running`、`auto_fix_enabled` 与槽位列表 |
| 编排与终端 | `POST /api/workspaces/{ws_id}/agents/{id}/start` | `StartAgentRequest -> AgentSlotState` | `BLOCKED` 返 `403`；需审批则立返 `WAITING_APPROVAL` 后台挂起 |
| 编排与终端 | `POST /api/workspaces/{ws_id}/agents/{id}/kill` | `— -> KillAgentResponse` | 连带强杀主 PTY 与验收子进程树，清空免问缓存，中断任务置 `FAILED` |
| 编排与终端 | `POST /api/workspaces/{ws_id}/orchestrator/start` | `StartOrchestratorRequest -> OrchestratorStateResponse` | 冻结配置传入槽位、预设、`auto_fix` 及任务/验收超时秒数 |
| 编排与终端 | `POST /api/workspaces/{ws_id}/orchestrator/stop` | `— -> OrchestratorStateResponse` | 停止该仓全部抢单协程并强杀活跃进程树 |
| 隔离区合并 | `GET /api/workspaces/{ws_id}/worktrees/{id}/diff` | `— -> WorktreeDiffResponse` | 对比 `base_commit` 并过滤嫁接清单（保留 `.../agents/{id}/diff` 兼容别名） |
| 隔离区合并 | `POST /api/workspaces/{ws_id}/worktrees/{id}/merge` | `— -> MergeResult` | 先剥离嫁接 `.env*`/Junction 再提交并 `--no-ff` 合并；冲突 `merge --abort` 返 `409` |
| 隔离区合并 | `DELETE /api/workspaces/{ws_id}/worktrees/{id}` | `— -> RemoveWorktreeResponse` | 被未完成子任务依赖或运行中返 `409`；先拆指针再删目录，置空任务 `worktree_id` |
| 安全网关 | `GET/POST /api/workspaces/{ws_id}/approvals*` | `ResolveApprovalRequest -> ApprovalRequest` | 首屏与重连拉取待决审批；支持任务级 `(agent_id, task_id, action_type)` 免问缓存 |
| 安全网关 | `POST /api/policy/check` | `PolicyCheckRequest -> PolicyCheckResponse` | 全局 Hook 端点：支持可选 `workspace_id`（缺省回退聚焦仓），放行 `cli-hook` / `desktop-ui`，断连自动撤销挂起 |
| 页面预览 | `GET /api/workspaces/{ws_id}/preview/ports` | `— -> PreviewPortsResponse` | 并发轻探测常见本机回环开发端口（跳过 `api_port` 与代理自身端口） |
| 页面预览 | `GET /api/workspaces/{ws_id}/preview/cdp-status` | `— -> CdpStatusResponse` | 探测本机预装 Edge/Chrome/Chromium 可用性，返回 `available` / `browser_name` / `executable_path` |
| 页面预览 | `GET /api/workspaces/{ws_id}/preview/sessions` | `— -> list[PreviewSessionInfo]` | 列出当前仓库已创建的活跃临时端口反向代理会话 |
| 页面预览 | `POST /api/workspaces/{ws_id}/preview/sessions` | `CreatePreviewSessionRequest -> PreviewSessionInfo` | 仅放行回环 `http://127.0.0.1\|localhost\|[::1]:<port>`（全局上限 `4` 并发），入口直返 `200` + `Set-Cookie` + `Referrer-Policy: same-origin`，隔离 `auth_token` 与 `bridge_token` |
| 页面预览 | `DELETE /api/workspaces/{ws_id}/preview/sessions/{session_id}` | `— -> ClosePreviewSessionResponse` | 立即关闭指定反向代理会话并释放临时端口；未知或跨仓返 `404` |
| 页面预览 | `POST /api/workspaces/{ws_id}/preview/design-note` | `CreateDesignNoteRequest -> DesignNoteResponse` | 原子落盘 `.harness/design-notes/dn-<id>.md`，可选按需调用本机 headless CDP 截取 `.harness/design-captures/cap-<id>.png` 与 Console/Network 日志 |

### 3.2 共享状态总线 (`backend/db/blackboard.py`)
- 连接初始化执行 `PRAGMA journal_mode=WAL;`、`PRAGMA busy_timeout=5000;`、`PRAGMA synchronous=NORMAL;`，采用 `isolation_level=None` + 显式 `asyncio.Lock` 串行写事务。
- `claim_next_task` 使用 `BEGIN IMMEDIATE` 事务结合 SQLite `json_each` 校验全部 `depends_on` 父任务均为 `COMPLETED` 后原子抢单。

### 3.3 隔离舱与环境嫁接 (`worktree.py` / `worktree_env.py` / `git_ops.py`)
- 隔离路径固定为 `<repo_root>/.harness/worktrees/<id>`，分支名 `harness/<id>`，创建时记录 `base_commit`（单父分支未合并时继承父快照提交实现分支接力；多未合并父分支暂缓抢单）。
- 自动嫁接主仓库 `node_modules`（Windows Junction / POSIX Symlink）与 `.env*`，清单写入 `.harness/env-links/<id>.json` 并注册至 `--git-common-dir/info/exclude`。

### 3.4 跨平台 PTY、超时保护、自动回炉与安全网关 (`core/`)
- `PtyAdapter` 统一封装 `ptyprocess`（POSIX 生成实例后显式配置增量 UTF-8 `errors="replace"` 解码器以兼容跨分块多字节字符与异常字节）与 `pywinpty`；`PtyRunner` 与 `task_executor` 实施单任务及验收独立 `asyncio.timeout`，超时强杀整棵子进程树。
- **Verify-on-Stop & 1 轮回炉**：主进程退 `0` 后执行 `verify_cmd`；若验收失败且开启 `auto_fix`，单次领取会话内将报错喂回原隔离舱自动自修最多 1 轮；跨轮次输出以分隔横幅落盘 `.harness/logs/<task_id>.log`。
- **安全分级**：隔离舱内常规删改判 `SAFE`；越界访问、`git push`、外网敏感传输判 `REQUIRES_APPROVAL`（任务级免问缓存终态清空，手动终端禁用免问勾选）；系统破坏命令判 `BLOCKED`。

## 4. 前端工作台交互规范 (`frontend/src/`)
- **双主题、发丝线分舱与自由开关**：首屏通过 `StartupGuard` 核验 `app: "agent-harness"` 身份指纹并支持离线故障分层；`tauri.conf.json` 底色与暖炭黑 `#0c0a09` 对齐，顶栏右侧提供 `AppearanceMenu`（深色 / 浅色 / 跟随系统、`terminalForceDark`、「恢复默认布局」）与三主区开关图标组；左栏、终端画布与右侧工作台均可独立关闭（关闭终端后右侧占满 `100%` 主区，全关时渲染 `EmptyWorkbenchCanvas`），全画布 6 处均支持 `SplitSash`（含 `[data-resizing]` iframe 遮罩、吸附折叠与双击复位），窄屏（`< 1280px`）自动折叠左栏而不再退化为浮动遮挡层。
- **左侧多仓库常驻树、Agent 重命名与垂直分栏**：支持最多 `8` 个仓库同屏常驻，左侧栏支持折叠/调宽（`180px–480px`，`< 130px` 吸附折叠）与多仓树 ↔ 任务队列之间的 `20%–80%` 垂直 `SplitSash` 分栏；每仓可独立展开 `1~4` 个 `AgentTreeRow`（含状态点、后台待审红点、后台运行唤回入口与双击/`F2`/CJK IME 原地重命名）；后台非聚焦仓触发高危审批时在顶栏显示全局待审提示条而不抢占输入焦点。
- **右侧单行可关闭四标签检视面板（`RightInspectorPanel`）**：采用 `@container` 自适应单行可关闭页签栏（`×`/中键关闭，尾部 `+` 重开，全关自动收起；关「页面预览」即时断开反向代理，关「代码编辑」保留未保存草稿与关窗守卫），支持拖宽（`24%–82%`）与「宽视图」，集成「代码编辑」（CodeMirror 6 多 Tab 乐观锁编辑、中键/批量关闭、可拖宽折叠文件树与单行头收口）、「变更 Diff」（可拖宽折叠列表、点击行带行号回流与分支合并）、「运行日志」与「页面预览」（单行主栏 + 可展开次级条、本机回环反向代理、桌面/平板/手机及「自由模式」自定义 `W × H` 拖拽视口、`DesignSelectionCard` 折叠/上下拉伸与按需 Edge/Chrome CDP 局部截图批注双出口）。
- **跨仓 1~4 Hairline 分屏真终端、全局快捷键与关窗守卫**：支持 `1~4` 槽位 `+`/`×` 开关（运行中窗格弹出隐藏保活/强杀关闭二选一气泡）、左右/上下方向切换与行列独立拉伸、窄屏 `SlotTabBar`、按 `${workspaceId}:${agentId}` 扁平挂载与 CSS `hidden + inert` 跨仓/后台保活、`11–16px` 字号、智能 `Ctrl+C/V`、全局快捷键（`Ctrl/Cmd+B`、`Ctrl/Cmd+\``、`Ctrl/Cmd+J`、`Ctrl/Cmd+Shift+F`、`Ctrl/Cmd+Shift+W`、`Ctrl/Cmd+Shift+L`、`F2`、`Esc` 仅关菜单/弹窗/选区而不关右栏）及汇总全部常驻仓的关窗二次确认守卫。
