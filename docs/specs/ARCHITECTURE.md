# ARCHITECTURE.md — 架构总览：Agent Harness

> 本文梳理 Agent Harness 的系统边界、四层单向依赖架构、核心模块职责、数据持久化布局、关键并发安全不变量与自动化架构红线。接口逐字段契约详见 [API.md](./API.md)，运维与构建流程详见 [OPERATIONS.md](../operations/OPERATIONS.md)。

---

## 1. 定位、范围与运行拓扑

- **系统定位**：基于 **Tauri v2（零业务 Rust）+ React 19 + Python 3.12** 构建的本地桌面端多 CLI Agent 并行隔离工作台。
- **范围内**：多本地 Git 仓库同屏常驻（最多 `8` 仓独立会话与按仓隔离 SQLite WAL / PTY / 策略代理）、任务看板与 DAG 调度、Git Worktree 隔离与环境嫁接、跨平台伪终端 PTY 托管与双键 WS 流转发、三级命令安全网关、内置 CodeMirror 6 多标签代码编辑（含 SHA-256 乐观锁安全写入与选区/Diff 行回流终端）、内置本机回环反向代理页面预览与 Design Mode 批注回流，以及受 `verify.py` 强制保护的前后端四层隔离。
- **范围外**：远程服务端部署、文件树新建/删除/重命名与浏览器内 Git 暂存、内置 Dev Server 托管器、原生桌面端业务逻辑实现。
- **三种运行模式**：
  1. **桌面开发模式**：`scripts/dev.py` 并行启动 Python 后端（`127.0.0.1:18420`）、Vite 开发服务器（`127.0.0.1:5173`）与 `tauri dev` 窗口，自动注入 `--parent-pid` 并托管进程树清理；
  2. **桌面生产模式**：`src-tauri/src/lib.rs` 通过 `tauri_plugin_shell`（`ShellExt`）拉起 PyInstaller 打包的 `agent-harness-backend` Sidecar，传入 `--host 127.0.0.1 --port 18420 --parent-pid <pid>`；后端看门狗每 `0.25s` 检测父进程存活；
  3. **纯浏览器模式（`--web-only`）**：不依赖 Rust 工具链，允许通过 `--port` 指定自定义监听端口并通过 `VITE_HARNESS_API_URL` 联调前后端。

---

## 2. 分层架构与单向依赖边界

```mermaid
flowchart TB
    subgraph Shell["桌面外壳与工程脚本 (Zero-Business-Rust)"]
        Tauri["src-tauri/src/lib.rs\nSidecarGuard + ShellExt(--parent-pid)"]
        Scripts["scripts/\nverify.py · dev.py · build_sidecar.py · check_ts_budgets.mjs"]
    end

    subgraph FE["frontend/src (React 19 · Strict TS · Tailwind v4 · Biome 2.x)"]
        direction TB
        FE_Comp["components/ (纯 UI 与 xterm 挂载容器)"]
        FE_Hook["hooks/ (全局同步、主题/布局偏好、终端/Diff/文件状态)"]
        FE_Svc["services/ (唯一允许 fetch & new WebSocket，Zod 运行时校验)"]
        FE_Type["types/ (与后端 models 1:1 对齐的 Schema、Diff/Markdown 纯函数)"]
        FE_Comp --> FE_Hook --> FE_Svc --> FE_Type
    end

    subgraph BE["backend/ (Python 3.12 · FastAPI · aiosqlite WAL · PTY)"]
        direction TB
        BE_Api["api/ (安全头部/Origin 校验、Depends 窄接口、REST/WS 路由)"]
        BE_Core["core/ (多仓注册与会话、任务调度、PTY、Worktree、安全策略、受控文件读写、预览代理与 CDP)"]
        BE_Db["db/ (BlackboardDB · isolation_level=None + asyncio.Lock)"]
        BE_Mod["models/ (frozen BaseModel · StrEnum · HarnessError)"]
        BE_Api --> BE_Core --> BE_Db --> BE_Mod
    end

    Shell -. "dev: dev.py | prod: ShellExt" .-> BE
    FE_Svc == "127.0.0.1:18420 HTTP REST + WS" ==> BE_Api
```

### 2.1 强制分层红线（自动化门禁守护）

- **后端（`test_architecture.py`）**：仅允许 `api -> core -> db -> models` 自上而下引用（所有上层可引用 `models/`），**严禁 `api` 直接导入 `db`**、严禁 `db` 导入 `fastapi` 或 `subprocess`、严禁 `core` 导入 `fastapi`。
- **前端（`test_architecture_fe_rust.py`）**：`frontend/src/` 顶层仅允许 `types/`、`services/`、`hooks/`、`components/` 与 5 个根文件（`App.tsx`、`main.tsx`、`vite-env.d.ts`、`index.css`、`App.css`）；严禁 `components/` 或 `App.tsx` 直接导入 `services/`、直接调用 `fetch` 或 `new WebSocket()`。
- **桌面外壳（`test_architecture_fe_rust.py`）**：`src-tauri/src/` 仅允许 `lib.rs` 与 `main.rs`（`<= 250` 行），`capabilities/default.json` 仅授予 `core:default`、`core:window:allow-close`、`core:window:allow-destroy`，禁止 `shell:*` WebView 权限。

---

## 3. 全量模块分组与职责

| 层级 | 目录 / 文件 | 核心职责与关键交互对象 |
| :--- | :--- | :--- |
| **Rust 外壳** | `src-tauri/src/lib.rs`, `main.rs`, `tauri.conf.json` | 生产态拉起 Sidecar、监听 `Stderr/Error/Terminated` 事件、通过 `tauri::plugin::Builder::js_init_script` 在页面脚本前同步注入 `window.__HARNESS_EXPECTED_PARENT_PID__` 并在 `PageLoadEvent::Finished` 补发失败状态；零业务逻辑 |
| **工程脚本** | `scripts/{verify,dev,dev_probe,build_sidecar}.py`, `check_ts_budgets.mjs` | 一键体量与静态测试门禁、开发态双服并行、与 CDP 共用 `backend/core/win_job.py` 管理 Windows 进程树、PyInstaller 单文件 Sidecar 打包 |
| **后端模型层** | `backend/models/{schemas,requests,workspaces,files,preview,design_assets,ws,errors}.py` | 不可变 Pydantic 模型（`frozen=True`）、4 个 `StrEnum`、7 个 `ErrorCode` 与 `HarnessError`、多仓/版本化 Git 元数据/文件读写/预览代理/设计附件契约、7 类 WS 事件与终端控制帧 |
| **后端数据层** | `backend/db/{blackboard,schema}.py` | `aiosqlite` WAL 模式异步 SQLite 封装，`BEGIN IMMEDIATE` + `json_each` 原子抢单、任务 CRUD、Patch 校验 |
| **后端运行时与调度** | `backend/core/{workspace_registry,workspace_queries,workspace_session,workspace_metadata,open_workspaces_store,runtime,runtime_guard,slot_registry,board,orchestrator,task_executor,task_design_assets,exec_gate,manual_runner,lifecycle_guard,presets,compressor,task_logger,events,recent_store,workspace_lock,local_endpoint}.py` | `WorkspaceRegistry` 管理最多 `8` 个独立 `WorkspaceSession` 与 `PreviewProxyManager`、后端进程实例/挂载/序列 `GitMetadataVersion` 时钟、1–4 槽位注册、DAG 看板服务、并发抢单、工位设计附件物化、Verify-on-Stop、1 轮回炉与 CLI 体检 |
| **后端终端与策略** | `backend/core/{terminal_hub,pty_runner,pty_adapter,pty_stream,line_guard,policy,policy_rules,policy_helpers,policy_parsers,policy_shell}.py` | 跨平台伪终端（`pywinpty`/`ptyprocess`）、`128 KB (131_072 字符)` 输出环形历史回放、输入/Resize 帧、行缓冲级指令拦截与三级安全策略代理 |
| **后端隔离区、文件与预览** | `backend/core/{worktree,worktree_create,worktree_commits,worktree_diff,worktree_env,env_manifest,worktree_guards,worktree_ownership,worktree_registration,worktree_service,teardown_pointers,git_ops,fs_browser,workspace_files,workspace_file_write,preview_proxy,preview_server,preview_forwarder,preview_ws_forwarder,preview_security,preview_headers,preview_bridge_js,preview_notes,design_note_service,design_terminal_prompt,cdp_browser,cdp_helpers,cdp_client,cdp_capture}.py` | `git worktree` 全生命周期、目录浏览与乐观锁安全文件写入，以及独立临时端口本机回环反向代理（HTTP + HMR WS + Design Mode 脚本注入 + 单行绝对路径终端引用 + 按需本机 Edge/Chrome CDP 局部截图与深度日志） |
| **后端路由层** | `backend/{main,api/{deps,security,listener,watchdog,routes_workspaces,routes_workspace,routes_tasks,routes_agents,routes_preview,ws}}.py` | `create_app` 工厂、CORS 与三档鉴权（公开 `/health`、`desktop-ui`、`cli-hook`）、父 PID 冲突校验与看门狗、33 个 REST 端点与 2 条 WS 通道 |
| **前端契约层** | `frontend/src/types/{protocol,requests,workspaces,workspaceFiles,editorThemes,designMode,designModeSchemas,diff,diffPath,shellPath,statusMeta,terminalThemes,markdownPreview}.ts` | 与 `backend/models/` 1:1 对齐的只读 Zod Schema（含 `DesignAssets` 与 `metadata_version`）、CodeMirror 6 双主题与懒加载语言映射、Design Mode `postMessage` 强校验与 CDP 契约、Unified Diff 与终端单行安全转义纯函数 |
| **前端服务层** | `frontend/src/services/{apiTransport,apiClient,previewApi,apiErrors,wsClient}.ts` | 唯一 HTTP/WS 客户端出口：自动注入 `X-Harness-Client` 与 `X-Harness-Parent-Pid`、按 `ws_id` 路由 REST（含 `PUT /file` 与 `/preview/*`）与 `/ws/terminal/{ws_id}/{agent_id}` |
| **前端 Hook 层** | `frontend/src/hooks/{useMultiWorkspaceState,multiWorkspaceReducer,multiWorkspaceSelectors,workspaceGitMetadata,workspaceFocusOrder,workspaceFocusReceipts,useWorkspaceNavigation,useHarnessState,useHarnessSync,snapshotSync,useHarnessActions,useHealthBootstrap,useCloseGuard,useWorkbenchControllers,useWorkbenchPaneLayout,useWorkbenchSessionPrefs,useWorkbenchLayout,useWorkbenchShortcuts,useInspectorPanelPrefs,inspectorTabLayout,workbenchSlotActions,layoutPrefsSchema,layoutPrefsMigration,useSplitResize,useLayoutPreferences,useThemePreference,useAgentAliases,terminalSplitLayout,useAgentTerminal,terminalFit,terminalKeepAlive,useCodeEditor,editorTabsState,editorTabClose,editorWorkspaceStore,usePreviewSession,previewSessionHelpers,previewSessionState,usePreviewBridge,useWorktreeDiff,useWorktreeMutations,useWorkspaceFiles}.ts` | 按 `workspace_id` 隔离的分片状态机与游标、基于 `metadata_version` 的版本化 Git 元数据合并、焦点选仓/选槽回执协调、`ah.layoutPrefs.v2` 混合持久化（`v1 -> v2` 自动迁移）、`SplitSash` 指针捕获 + `iframe` 防断触缩放、三主区/最大化还原与发丝线分屏轨道计算、动态检视页签布局、按仓保活多 Tab 编辑器与 409 乐观锁状态、单调序号互斥预览会话/CDP 探测与双向桥接、跨仓终端保活与多仓关窗汇总 |
| **前端组件层** | `frontend/src/App.tsx`, `index.css`, `main.tsx`, `components/{WorkbenchShell,WorkbenchMainArea,WorkbenchInspectorColumn,WorkbenchModals,EmptyWorkbenchCanvas,SplitSash,Toolbar,AppearanceMenu,BackgroundApprovalBanner,WorkspaceSwitcher,RunControlGroup,WorkspaceSidebar,WorkspaceTree,WorkspaceTreeNode,WorkspaceClosePrompt,AgentTreeRow,AgentContextMenu,InlineRenameInput,TaskBoard,TaskCard,TerminalWorkspace,TerminalSplitGrid,TerminalClosePopover,SlotTabBar,TerminalPane,TerminalEmptyOverlay,RightInspectorPanel,InspectorHeader,InspectorTabBar,InspectorDiffView,WorkspaceFilesTab,WorkspaceFileTree,CodeEditorPane,CodeEditorChrome,EditorBanners,CodeMirrorSurface,EditorTabBar,EditorTabMenus,MarkdownPreviewView,FilePreviewPane,PreviewBrowserTab,PreviewHeaderControls,PreviewViewportStage,PreviewFreeformHandle,DesignSelectionCard,DesignSelectionMeta,DesignCdpToggle,DiffFileSidebar,DiffFileViewer,StartupGuard,ApprovalModal,CloseConfirmModal,TaskFormModal,WorkspacePickerModal,StatusDot,Icons}.tsx` | 双主题语义 CSS 变量与 Hairline 发丝线分舱、`AppearanceMenu` 三态主题/暗底/重置布局、左栏多仓树与任务队列垂直分栏、跨仓隐式保活 1–4 自由分屏终端与运行中关闭气泡、全关空画布、右侧 `@container` 单行可关闭动态四标签检视面板（代码编辑含中键/批量关闭、变更 Diff、运行日志、页面预览与自由像素视口/可折叠 Design Mode）、待审顶栏提示条及多仓关窗确认模态框 |

---

## 4. 数据存储与持久化布局

### 4.1 仓库内部运行目录（`<repo_root>/.harness/`，默认写入 Git exclude）

| 路径 | 职责与持久化方式 |
| :--- | :--- |
| `.harness/blackboard.db` (+ `-wal` / `-shm`) | SQLite WAL 数据库；仅包含 `tasks` 表（`task_id`, `title`, `prompt`, `design_assets`, `verify_cmd`, `depends_on` JSON 字符串, `status`, `assigned_agent_id`, `worktree_id`, `worktree_path`, `base_commit`, `snapshot_commit`, `attempt_count`, `summary_result`, `created_at`, `updated_at`） |
| `.harness/worktrees/<worktree_id>/` | `git worktree` 物理目录，对应分支 `harness/<worktree_id>`；挂载嫁接的 `node_modules` 与 `.env*` |
| `.harness/env-links/<worktree_id>.json` | 隔离区环境嫁接清单 JSON（记录链接与复制文件，供 Diff 过滤、合并剥离与清理拆解使用） |
| `.harness/prompts/<task_id>.md` | 落地保存的多行任务 Prompt 及 `Auto-Fix` 轮次失败上下文 |
| `.harness/logs/<task_id>.log` | 主 CLI 与验收命令完整标准输出流及轮次分隔横幅 |
| `.harness/design-notes/dn-<id>.md` | Design Mode 采集的完整 DOM/CSS/源码定位/页面报错、可选 CDP 日志及人工修改批注（已受 `.harness/` Git exclude 保护） |
| `.harness/design-captures/cap-<id>.png` | 按需调用本机预装 Edge/Chrome CDP 截取的选中元素局部 PNG 像素截图（最大 8 MB，已受 `.harness/` Git exclude 保护） |
| `.harness/workspace.lock` | 跨进程工作区独占文件锁，防止多实例同时挂载同一仓库 |
| `.harness/workspace.owner.json` | 当前活跃工作区所属后端 `pid` 与端口租约记录 |

### 4.2 本机用户目录与浏览器存储

批注转任务时，SQLite `tasks.design_assets` 以可空 JSON 记录明确授权的批注和截图。旧库添加可空列，不改已有任务。仅在任务执行器创建工位后物化这些文件，不批量嫁接主仓 `.harness`。

- **用户级数据目录**（Windows `%LOCALAPPDATA%\AgentHarness\`，POSIX `~/.agent-harness/`）：
  - `open_workspaces.json`（配 `.lock` 文件锁）：跨重启持久化已打开常驻仓库列表（`open_roots`）与当前聚焦路径（`active_root`），上限 `MAX_OPEN_WORKSPACES = 8`；
  - `recent_workspaces.json`（配 `.lock` 文件锁）：跨后端实例原子合并最近工作区列表（最多 `8` 条）；
  - `workspace/`：无显式 `--workspace` 且当前工作目录不可写时的默认回退目录。
- **浏览器 `localStorage`（纯前端 UI 状态，不耦合后端数据库）**：
  - 主题模式与终端强制深色开关（`useThemePreference`）、`ah.layoutPrefs.v2` 混合布局偏好（由 `v1` 自动迁移：包含三主区/子面板开关、比例与预览自由视口全局配置，以及按 `repo_root` 维度 LRU 上限 `16` 的 `byRepo` 槽位与分屏方向/比例记忆，支持 `useSplitResize` 拖拽松手落盘与一键恢复默认值）、按 `workspace.repo_root` 维度隔离的 Agent 别名映射（`useAgentAliases`）。

---

## 5. 关键架构不变量、安全边界与技术取舍

### 5.1 核心架构与安全不变量

1. **REST 快照与 WS 事件防乱序（`snapshotSync.ts` / `workspaceGitMetadata.ts` / `workspaceFocusOrder.ts`）**：工作区切换或首屏拉取快照期间缓存飞行中 WS 事件，待 `GET /api/workspaces/{ws_id}/tasks` / `GET /api/workspaces/{ws_id}/agents` / `GET /api/workspaces/{ws_id}/approvals` 快照落地后，按版本游标过滤旧工作区残留并重放有效增量；顶栏 Git 元数据在携带 `metadata_version` 时按 `(instance, mount, sequence)` 单调更新并过滤旧 `revision` 或过期 `instance` 帧（省略/为 `null` 的无版本旧载荷仍保持直接覆盖兼容，属已知边界）；多仓选仓、选槽与审批切仓由 `workspaceFocusOrder` / `workspaceFocusReceipts` 按会话 `revision` 与 HTTP/WS 回执协调，防止乱序回包覆盖用户最新选择。
2. **Worktree 拆解防误删主仓与防篡改（`teardown_pointers.py` / `worktree_ownership.py` / `env_manifest.py`）**：
   - 删除前先通过 `verify_teardown_pointers` 只读核对，确认不存在指向隔离区外且未登记在 Manifest 或已提交 Git 树中的异常 symlink/junction；
   - `prepare_teardown_pointers` 先自深向浅安全 `unlink_pointer_sync` 已验证内部指针与已提交外部 symlink，再执行 `git worktree remove --force`；
   - 若因临时文件锁导致 `git worktree remove` 删除半途中断并注销了工作区注册，`verify_backoff_teardown_target` 仍通过无重定向路径、非零 `(st_dev, st_ino)` 目录指纹、`.git` 消失且分支 OID 未漂移六重守卫，在安全前提下完成残留清退。
3. **跨平台进程树清理**：POSIX 创建独立进程组（`start_new_session=True` + `os.killpg`），Windows 下采用 Job Object（`win_job.py`）与 `taskkill /F /T /PID` 确保超强杀/退出时子进程树无孤儿残留。
4. **终端 HIDDEN 保活与动态主题**：`TerminalSplitGrid` 以扁平稳定的 `${wsId}:${agentId}` sibling 挂载键渲染全部已挂载终端，通过 CSS `gridArea` 排布展示槽位并以 `hidden` + `inert` 隐藏跨仓或后台保活槽位，配合 `[data-resizing]` 全局拖拽锁（`iframe { pointer-events: none; }`）与 `ResizeObserver` 重新测量尺寸，避免分屏比例调节、切分方向切换或后台隐藏造成 `xterm` 缓冲区丢失或 WS 断连。
5. **受控文件读写防越界、脱敏与乐观锁（`workspace_files.py` / `workspace_file_write.py`）**：规范化拒绝绝对路径、`..`、NTFS ADS 冒号、Windows 保留设备名及末尾点/空格，双重 `resolve().is_relative_to(base_root)` 阻止符号链接逃逸，目录树过滤指向 `.git`/`.harness` 的符号链接，对全路径段执行敏感名检查（`.env*`/`.envrc`/`id_rsa*`/`*.pem`/`*.key` 等）强制脱敏/拒写，且在 Windows 与 macOS APFS 均对嫁接路径折叠大小写；写入持有 `repo_lock` 与每仓 `file_write_lock`（消除同 ETag 并发丢写），仅限已有常规文本文件，POSIX 启用 `O_NOFOLLOW`/`os.access`、关闭前 `os.fstat(fd)`，Windows 对 `os.replace` 瞬时锁做有界退避重试（耗尽返 `409`），同目录 `.tmp` + `fsync` + `os.replace` 原子落盘。
6. **本机回环预览反向代理与按需 CDP 安全边界（`preview_*` / `cdp_*`）**：
   - 仅放行回环 `http://127.0.0.1|localhost|[::1]:<port>` 且实时拦截 `api_port`、代理自身端口与无头浏览器 DevTools 端口；入口直返 `200` + `Referrer-Policy: same-origin` + `Set-Cookie (Max-Age=1800)`，严格隔离 `auth_token` 与 `bridge_token`，上游 `Referer` 剥离令牌；
   - CSP 改写保留 `'unsafe-inline'` 语义并同步处理 `<meta CSP>`，HTML 注入跳过注释/`<script>` 且支持 `<meta charset>`/BOM 嗅探；前端 `usePreviewBridge` 同时校验 `event.origin`、`event.source === iframe.contentWindow` 与 `bridge_token`；
   - Windows 浏览器探测先查受信任安装目录、过滤 CWD 与 `.bat`/`.cmd` 防劫持，并通过 shared `win_job.py`（`JobObject`）托管无头浏览器进程树；Linux 优先探测 `.deb` 版 Chrome/Edge 再回退 Chromium，POSIX `PATH` 同样过滤 `.`/CWD 并保留符号链接 `argv[0]` 原名，Linux 启动自动附加 `--disable-dev-shm-usage` 且不禁用 Chromium 沙箱；CDP 通过动态 `blocked_ports` + `Target.setAutoAttach` + `Fetch.requestPaused` 阻断重定向与子目标 SSRF（禁用 `blob:`），`Page.navigate` 前复位 `_loaded` 防白屏并结合 `Page.getLayoutMetrics` 与 `scroll_x`/`scroll_y` 视口坐标钳位裁剪；批注落盘使用动态反引号围栏与全字段 ANSI/换行净化；销毁时跨平台连带清理浏览器子进程树与临时目录。

### 5.2 信任与副作用边界

| 边界 | 输入方 / 信任假设 | 允许的副作用 | 限制与验证机制 |
| :--- | :--- | :--- | :--- |
| **HTTP/WS 跨进程边界** | 同机受信任 Origin 与携带 `X-Harness-Client` 的客户端 | 触发任务、多仓挂载/聚焦/卸载、命令策略评估、受控文件保存与终端输入 | 强制校验白名单 Origin（拒 `"null"`）、`X-Harness-Client`、桌面实例 `parent_pid` 与 `SAFE_ID_PATTERN` |
| **CLI Hook 网关边界** | 本机 AI CLI 工具扩展脚本（`cli-hook`） | 挂起请求直到用户在桌面端审批 | 客户端断连后 `0.25s` 轮询触发撤销审批，不留幽灵弹窗 |
| **Worktree 隔离区文件读写** | 沙箱内运行的本地 CLI 与桌面端 CodeMirror 6 编辑器 | CLI 在隔离区目录工作；桌面端可编辑已有常规文本文件 | 禁止新建/删改名与 Git 暂存；硬阻断 `.git`/`.harness`/全路径段敏感/Windows 保留设备名/symlink/嫁接文件；`512 KB` 编辑读取上限、`1 MB` 写入上限、`repo_lock` + `file_write_lock` 与 SHA-256 `expected_etag` 乐观锁防覆盖 |
| **内置页面预览与按需 CDP** | 同机受信任桌面壳（`desktop-ui`）与本地开发服 | 代理回环 HTTP/HMR WS、落盘 `.harness/design-notes/` 与 `.harness/design-captures/` | 仅放行回环地址、全局上限 `4` 代理会话、双密钥 `auth_token`/`bridge_token` 隔离、CDP `Fetch.requestPaused` + `Target.setAutoAttach` SSRF 阻断与单 PNG `8 MB` 上限 |

### 5.3 关键选择与既有兼容义务

仓库短 ID 是已解析路径的哈希，不是物理身份。挂载、恢复与清单去重按文件系统目录身份判断；不同目录哈希碰撞返回冲突，不能复用另一仓会话。

- **关键取舍**：通过 `WorkspaceRegistry` 管理每仓完全独立的 `WorkspaceSession`（每仓各自拥有独立的 `BlackboardDB` SQLite WAL、`WorkspaceLock`、`RequestDrainGate`、`TerminalHub` 与 `PolicyProxy`），既实现最多 `8` 仓同屏常驻并发，又彻底杜绝跨仓表锁竞争与资源泄漏；卸载单仓仅排空该仓请求，零影响其他常驻仓。前端代码编辑器按需引入轻量模块化的 CodeMirror 6（`@codemirror/*`），Markdown 预览与 Unified Diff 则保持轻量纯函数解析、零新增重型 npm 依赖。
- **既有兼容义务**：
  - REST 路由保留 `GET /api/workspaces/{ws_id}/agents/{agent_id}/diff` 作为 `GET /api/workspaces/{ws_id}/worktrees/{worktree_id}/diff` 的兼容映射端点，`POST /api/policy/check` 缺省 `workspace_id` 时回退当前聚焦仓兼容旧 Hook；
  - 前后端严格维持 `backend/models/` ⇄ `frontend/src/types/{protocol,requests,workspaces}.ts` 的 1:1 只读数据结构兼容；
  - 全库严守 [CLEAN_CODE.md](./CLEAN_CODE.md) 单文件 `<= 250` 行、函数参数 `<= 5`（含 `self`）、单类公开方法 `<= 5`、Ruff 圈复杂度 `<= 10` 与 Biome 认知复杂度 `<= 12` 预算。

---

## 6. 关联文档与维护触发

- **规范与接口文档**：[SPEC.md](./SPEC.md)、[CLEAN_CODE.md](./CLEAN_CODE.md)、[BUSINESS.md](./BUSINESS.md)、[API.md](./API.md)、[OPERATIONS.md](../operations/OPERATIONS.md)
- **维护触发**：每当新增/调整顶层运行模式、跨进程鉴权机制、四层模块划分、持久化 Schema 或安全架构红线时，须同步更新本文并通过 `uv run --project backend python scripts/verify.py`。
