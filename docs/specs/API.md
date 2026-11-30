# API.md — Agent Harness 跨进程接口契约文档

> **代码真源**：[backend/api/](../../backend/api/) · [backend/models/](../../backend/models/) · [frontend/src/types/](../../frontend/src/types/) · [frontend/src/services/](../../frontend/src/services/)。

---

## 1. 传输基线、Origin 白名单与防盗连鉴权

- **默认监听地址**：HTTP `http://127.0.0.1:18420`、WebSocket `ws://127.0.0.1:18420`（`--host` 仅限 `127.0.0.1` 或 `localhost`）。
- **CORS & WebSocket `Origin` 白名单**（拒绝 `"null"` 来源；生产态默认仅放行 Tauri Origin，`5173` 开发地址与 `/docs`、`/redoc`、`/openapi.json` 仅在显式开启 `--allow-dev-origin` 时放行）：
  - Tauri 默认放行：`tauri://localhost`、`http://tauri.localhost`、`https://tauri.localhost`
  - 仅 `--allow-dev-origin` 额外放行：`http://127.0.0.1:5173`、`http://localhost:5173`
- **CORS 允许请求头**：`Content-Type`、`X-Harness-Client`、`X-Harness-Parent-Pid`。
- **三档鉴权守卫（`backend/api/security.py`）**：
  1. **公开端点**：仅 `GET /api/health` 免鉴权头（返回固定应用指纹 `app: "agent-harness"`）。
  2. **桌面端受保护端点（`verify_client_header`）**：强制 `X-Harness-Client: desktop-ui`（缺失或错误返 `403 FORBIDDEN`）；若同时传入 `X-Harness-Parent-Pid`（桌面生产态由 Rust 注入），需校验为正整数（非法返 `400 VALIDATION_ERROR`）且与后端运行时 `parent_pid` 一致（不一致返 `409 CONFLICT`）。
  3. **Hook 策略端点（`verify_hook_client_header`）**：仅用于 `POST /api/policy/check`，放行 `X-Harness-Client` 为 `cli-hook` 或 `desktop-ui`（否则返 `403 FORBIDDEN`）。
  4. **WebSocket 握手校验（`verify_ws_origin`）**：必须命中上述 `ALLOWED_ORIGINS`，且若携带 `?parent_pid=` 查询参数须与后端 `parent_pid` 一致；不合规连接直接以状态码 `1008`（`WS_1008_POLICY_VIOLATION`）关闭。

---

## 2. 统一错误契约

所有领域异常 `HarnessError`、请求参数校验异常 `RequestValidationError` 与未捕获异常均统一序列化为 `ErrorResponse`：

```json
{
  "code": "CONFLICT",
  "message": "Cannot switch workspace while orchestrator or agents are active"
}
```

| `ErrorCode` 枚举值 | 常见 HTTP 状态码 | 典型触发场景 |
| :--- | :---: | :--- |
| `VALIDATION_ERROR` | `400` | Pydantic/Path/Query 参数格式无效、`worktree_id` 或 `task_id` 不匹配 `SAFE_ID_PATTERN`、`shell` 预设混入自动编排 |
| `FORBIDDEN` | `403` | 缺失/非法 `X-Harness-Client`、尝试读写工作区外文件/绝对路径/`..`/Windows 保留设备名/受保护或嫁接文件、预览非回环 SSRF 目标、手动启动命中 `BLOCKED` 系统命令 |
| `NOT_FOUND` | `404` | `task_id` / `worktree_id` / `request_id` / `session_id` / 文件路径或符号链接环目标不存在 |
| `CONFLICT` | `409` | 编排/Agent 活跃时卸载工作区、超 `MAX_OPEN_WORKSPACES=8` 或预览并发上限 `4`、停机期间并发开仓、多桌面实例 `parent_pid` 冲突、`PUT /file` 乐观锁 `expected_etag` 失配或 Windows 文件锁重试耗尽、任务依赖阻断删除、Worktree 指针校验阻断或 Git Merge 冲突 |
| `GIT_ERROR` | `500` | Git 命令失败或当前工作区非有效 Git 仓库提交环境 |
| `PROCESS_ERROR` | `500` | PTY 或子进程启动异常 |
| `INTERNAL_ERROR` | `500` | 未预期服务端内部异常（返回固定 `"Internal server error"`） |

> 前端 `apiErrors.ts` 在客户端额外区分 `NETWORK_ERROR`（断网/超时）、`SCHEMA_ERROR`（Zod 运行时响应解析失败）与 `PORT_CONFLICT`（`18420` 端口被非 `agent-harness` 服务占用）。

---

## 3. HTTP REST 接口全表（33 个端点）

### 3.1 系统探测、全局与多仓库生命周期（`routes_workspaces.py`）

`WorkspaceInfo` 与 `WorkspaceSummary` 可选携带 `metadata_version`（`GitMetadataVersion | null`），用于对同一 `workspace_id` 的 Git 元数据（`branch`、`head_commit`、`is_git_repo`）定序：每个后端 `WorkspaceRegistry` 进程生成唯一 32 位小写十六进制 `instance` 与单调递增 `mount`，会话启动时 `sequence = 1`，每次刷新或广播 `workspace_changed` 递增 `sequence`。前端按 `(instance, mount, sequence)` 仅接受同实例内严格递增的版本（后端重启切换 `instance` 时由 `GET /api/health` 或 `GET /api/workspaces` 确认替换并作废旧实例帧），即使 `WorkspacesSnapshotResponse` 的 `revision` 乱序也防止旧响应回退顶栏分支/HEAD 显示。**无版本兼容边界**：为兼容省略或为 `null` 的旧载荷，`metadata_version` 缺失时前端仍沿用直接覆盖语义，无法在并发乱序的多个无版本快照间区分先后（已知限制）。

| 方法与路径 | 鉴权 | Query / Request Body | Response (`200`) | 关键错误码与约束 |
| :--- | :---: | :--- | :--- | :--- |
| `GET /api/health` | 公开 | 无 | `HealthResponse` | 返回 `status: "ok"`、`app: "agent-harness"`、`workspaces_count`、`total_active_agents`、`active_workspace_id`、`active_workspace`（含 `metadata_version`）、`parent_pid` |
| `GET /api/workspace/browse` | `desktop-ui` | Query: `path?: string` | `DirectoryBrowseResponse` | 枚举目录子文件夹并标注 `.git` 仓库与系统盘符；非法 UNC（含混合斜杠 `\/`/`/\`）或 `\x00` 路径返 `400`，目录不存在返 `404` |
| `GET /api/presets` | `desktop-ui` | 无 | `list[CliPresetStatus]` | 清洗 `CLAUDECODE` 环境变量后探测本机 `claude`、`codex`、`gemini`、`shell` 与 `custom` 可用性 |
| `GET /api/workspaces` | `desktop-ui` | 无 | `WorkspacesSnapshotResponse` | 返回全部常驻仓库摘要（含 `revision`、`active_workspace_id`、`recent_workspaces` 及每仓 `metadata_version`） |
| `POST /api/workspaces` | `desktop-ui` | `OpenWorkspaceRequest` | `WorkspacesSnapshotResponse` | 挂载新仓库（按文件系统物理目录身份去重，已打开则幂等聚焦）；超 `MAX_OPEN_WORKSPACES=8`、不同目录短 ID 哈希碰撞或目录锁冲突返 `409`，路径不存在返 `404`；广播 `workspaces_changed` |
| `POST /api/workspaces/{ws_id}/focus` | `desktop-ui` | Path: `ws_id: SafeIdStr` | `WorkspacesSnapshotResponse` | 切换默认聚焦仓库（其他仓有活跃 Agent 或排空关仓期间亦允许对其他仓自由切换）；未知 `ws_id` 返 `404`；广播 `workspaces_changed` |
| `DELETE /api/workspaces/{ws_id}` | `desktop-ui` | Path: `ws_id: SafeIdStr` | `CloseWorkspaceResponse` | 仅当该仓自身存在活跃 Agent 或编排运行中、排空超时或常驻清单持久化失败返 `409`；独立排空该仓 `drain_gate` 并释放资源，零影响其他常驻仓；广播 `workspaces_changed` |

### 3.2 文件读写与隔离区操作（`routes_workspace.py`，作用域 `/api/workspaces/{ws_id}`）

普通关仓在排空超时、或已配置的常驻清单写入失败时返回 `409`，恢复该仓请求准入，不释放会话或锁。确认关闭前先持久化剩余仓库；服务退出等待已接手的关仓清理，不会使已确认关闭的仓库在重启时重新出现。不同仓可在排空期间独立切焦点。

文件保存会在临时文件刷盘后、每次替换尝试前重新读取目标并校验 ETag。原子替换保证整文件可见，不等同于对不协作外部写方的原子比较交换：最后一次检查与系统替换之间仍有极短竞态。

| 方法与路径 | 鉴权 | Params / Query / Body | Response (`200`) | 关键错误码与约束 |
| :--- | :---: | :--- | :--- | :--- |
| `GET /api/workspaces/{ws_id}/files` | `desktop-ui` | Query: `path: string = ""`, `worktree_id?: SafeIdStr` | `WorkspaceFilesResponse` | 单层懒加载文件树；`.git`/`.harness`/越界路径返 `403`，未知 `ws_id`/`worktree_id` 或缺失目录返 `404`；过滤逃逸 symlink，标注 `is_sensitive` 与 `is_ignored` |
| `GET /api/workspaces/{ws_id}/file` | `desktop-ui` | Query: `path: string`, `worktree_id?: SafeIdStr` | `WorkspaceFilePreviewResponse` | 拒绝绝对路径/`..`/`:`/`.git`/`.harness`（`403`）；符号链接环或不存在返 `404`；命中 `.env*`/`id_*`/`*.pem`/`*.key` 返 `redacted: true`；上限 `512 KB` / `5000` 行；返回 `etag`（SHA-256）、`mtime_ns`、`editable` 与 `readonly_reason` |
| `PUT /api/workspaces/{ws_id}/file` | `desktop-ui` | Body: `WriteWorkspaceFileRequest` | `WriteWorkspaceFileResponse` | 仅限覆写已有常规文本文件（不存在返 `404`）；硬阻断 `.git`/`.harness`/全路径段敏感文件（含 `.envrc`）/Windows 保留设备名/symlink/只读文件/嫁接文件（`403`）；空串 `worktree_id` 拒 `400 VALIDATION_ERROR`；持 `repo_lock` + 单仓 `file_write_lock` 强校验 `expected_etag` SHA-256 乐观锁（失配或 Windows 瞬时锁重试耗尽返 `409`，除非 `force_overwrite=true`）；上限 `1 MB` UTF-8 拒 `\x00`；同目录 `.tmp` + `fsync` + `os.replace` 原子落盘 |
| `GET /api/workspaces/{ws_id}/worktrees/{worktree_id}/diff` | `desktop-ui` | Path: `ws_id`, `worktree_id: SafeIdStr` | `WorktreeDiffResponse` | 不存在返 `404`；基于 `base_commit` 计算并过滤 `.harness/env-links/<id>.json` 中记录的嫁接路径 |
| `GET /api/workspaces/{ws_id}/agents/{agent_id}/diff` | `desktop-ui` | Path: `ws_id`, `agent_id: AgentIdStr` | `WorktreeDiffResponse` | **兼容别名**：优先使用槽位已绑定的 `worktree_id`；未绑定时回退按 `target_id = agent_id` 查询对应 Worktree Diff，对应隔离区不存在再返 `404` |
| `POST /api/workspaces/{ws_id}/worktrees/{worktree_id}/merge` | `desktop-ui` | Path: `ws_id`, `worktree_id: SafeIdStr` | `MergeResult` | 不存在返 `404`；先剥离嫁接防泄密、创建提交再执行 `git merge --no-ff`；活跃占用、指针异常或冲突均返 `409` |
| `DELETE /api/workspaces/{ws_id}/worktrees/{worktree_id}` | `desktop-ui` | Path: `ws_id`, `worktree_id: SafeIdStr` | `RemoveWorktreeResponse` | 不存在返 `404`；活跃或被未完成子任务依赖返 `409`；校验指针、卸载内部指针并带退避清理目录后置空任务 `worktree_id` |

### 3.3 任务看板与 DAG 队列（`routes_tasks.py`，作用域 `/api/workspaces/{ws_id}`）

`CreateTaskRequest` 可选 `design_assets`，`TaskSpec` 返回该字段（普通任务为 `null`）。值为 `{note, screenshot}`：服务生成的 `.harness/design-notes/dn-<12位小写十六进制>.md` 与可空的 `.harness/design-captures/cap-<12位小写十六进制>.png`。只将显式指定的文件复制到本任务工位的相同相对路径，不解析 Prompt 提取授权。

| 方法与路径 | 鉴权 | Query / Request Body | Response (`200`) | 关键错误码与约束 |
| :--- | :---: | :--- | :--- | :--- |
| `GET /api/workspaces/{ws_id}/tasks` | `desktop-ui` | 无 | `list[TaskSpec]` | 按看板返回任务清单（含 `depends_on`、`snapshot_commit`、`attempt_count`） |
| `POST /api/workspaces/{ws_id}/tasks` | `desktop-ui` | `CreateTaskRequest` | `TaskSpec` | 校验全部 `depends_on` 存在（缺失返 `404`），服务端生成 UUID 短串 `task_id` 并广播 `task_updated` |
| `POST /api/workspaces/{ws_id}/tasks/{task_id}/retry` | `desktop-ui` | Body 可选: `RetryTaskRequest` | `TaskSpec` | 未知 `task_id` 返 `404`；非 `FAILED` 状态返 `409`；安全清理残留重名隔离区并重置 `PENDING` |
| `DELETE /api/workspaces/{ws_id}/tasks/{task_id}` | `desktop-ui` | 无 | `DeleteTaskResponse` | 未知 `task_id` 返 `404`；运行中或被未完成子任务依赖返 `409`；清理日志、隔离区并广播 `task_deleted` |
| `GET /api/workspaces/{ws_id}/tasks/{task_id}/log` | `desktop-ui` | 无 | `TaskLogResponse` | 未知 `task_id` 返 `404`；读取 `.harness/logs/<task_id>.log` 并去除 ANSI 控制符 |

### 3.4 编排器、Agent 终端控制与审批网关（`routes_agents.py`）

| 方法与路径 | 鉴权 | Request Body | Response (`200`) | 关键行为与约束 |
| :--- | :---: | :--- | :--- | :--- |
| `GET /api/workspaces/{ws_id}/agents` | `desktop-ui` | 无 | `AgentsSnapshotResponse` | 返回 `orchestrator_running`、`auto_fix_enabled` 与 1–4 槽位实时状态 |
| `POST /api/workspaces/{ws_id}/agents/{agent_id}/start` | `desktop-ui` | Body 可选: `StartAgentRequest` | `AgentSlotState` | 启动手动终端（默认 `shell`）；命中 `BLOCKED` 返 `403`；编排运行中/槽位或任务 ID 冲突返 `409`；命中高危动作则挂起并立返 `WAITING_APPROVAL` |
| `POST /api/workspaces/{ws_id}/agents/{agent_id}/kill` | `desktop-ui` | 无 | `KillAgentResponse` | 连带强杀主 PTY 与验收子进程树，清空该槽位/任务免问缓存，中断任务置 `FAILED` |
| `POST /api/workspaces/{ws_id}/orchestrator/start` | `desktop-ui` | Body 可选: `StartOrchestratorRequest` | `OrchestratorStateResponse` | 默认启动 `("agent-1", "agent-2")` + `claude` + `auto_fix=true`；禁止传 `shell`；已有运行会话或停机中返 `409` |
| `POST /api/workspaces/{ws_id}/orchestrator/stop` | `desktop-ui` | 无 | `OrchestratorStateResponse` | 取消该仓工作协程并强杀该仓所有活跃槽位进程树，不影响其他常驻仓 |
| `GET /api/workspaces/{ws_id}/approvals` | `desktop-ui` | 无 | `list[ApprovalRequest]` | 返回按序号排序的该仓当前全部待决审批 |
| `POST /api/workspaces/{ws_id}/approvals/{request_id}` | `desktop-ui` | `ResolveApprovalRequest` | `ApprovalRequest` | 未知 `request_id` 返 `404`；提交批准/拒绝决议，仅非手动任务 (`task_id != null`) 且批准时写入 `(agent_id, task_id, action_type)` 免问缓存 |
| `POST /api/policy/check` | `cli-hook` / `desktop-ui` | `PolicyCheckRequest` | `PolicyCheckResponse` | 全局 Hook 端点：按可选 `workspace_id` 定位会话（缺省回退聚焦仓）；未知仓或未注册/非活跃 `agent_id` 返 `403`；`REQUIRES_APPROVAL` 挂起长轮询并每 `0.25s` 检测客户端断开 |

### 3.5 内置页面预览代理与 Design Mode 批注（`routes_preview.py`，作用域 `/api/workspaces/{ws_id}/preview`）

`terminal_prompt` 是不自动执行的单行文本，仅引用本次批注和可选截图的本机绝对路径，不依赖终端当前目录；`rel_path`、`screenshot_rel_path` 和 `task_prompt` 仍使用仓内相对路径。转为任务时只在该任务工位复制显式附件，POSIX 副本创建权限不宽于源文件且仅限所有者。

| 方法与路径 | 鉴权 | Query / Request Body | Response (`200`) | 关键安全护栏与约束 |
| :--- | :---: | :--- | :--- | :--- |
| `GET /api/workspaces/{ws_id}/preview/ports` | `desktop-ui` | 无 | `PreviewPortsResponse` | 并发轻探测常见本机开发端口（跳过 `api_port` 与自身代理端口），返回活跃地址建议 |
| `GET /api/workspaces/{ws_id}/preview/sessions` | `desktop-ui` | 无 | `list[PreviewSessionInfo]` | 返回当前仓库已创建的活跃临时端口反向代理会话 |
| `POST /api/workspaces/{ws_id}/preview/sessions` | `desktop-ui` | `CreatePreviewSessionRequest` | `PreviewSessionInfo` | 仅放行本机回环 `http://127.0.0.1\|localhost\|[::1]:<port>` 且禁指向 `api_port`/代理端口（违者 `403`）；全局上限 `4` 并发（超限 `409`）；独立端口透明转发 HTTP + HMR WS（入口直返上游 `200` + `Set-Cookie` + `Referrer-Policy: same-origin` 并隔离 `auth_token` 与 `bridge_token`，严格 `Origin` 校验）并注入 Design Mode 探针 |
| `DELETE /api/workspaces/{ws_id}/preview/sessions/{session_id}` | `desktop-ui` | Path: `ws_id`, `session_id: SafeIdStr` | `ClosePreviewSessionResponse` | 立即关闭代理并释放临时端口；未知或跨仓返 `404` |
| `GET /api/workspaces/{ws_id}/preview/cdp-status` | `desktop-ui` | 无 | `CdpStatusResponse` | 探测本机预装 Edge/Chrome/Chromium 可用性（零额外安装包体量），返回 `available` / `browser_name` / `executable_path` |
| `POST /api/workspaces/{ws_id}/preview/design-note` | `desktop-ui` | `CreateDesignNoteRequest` | `DesignNoteResponse` | 原子落盘 `.harness/design-notes/dn-<id>.md`；可选启用 `include_screenshot` / `include_cdp_logs` 通过受 CDP `Fetch` SSRF 守护的本机 headless 浏览器截取 `.harness/design-captures/cap-<id>.png` 与 Console/Network 日志，无浏览器或超时优雅降级纯文本不阻塞 |

> **预览代理鉴权与隔离说明**：前端 iframe 加载 `proxy_url` 入口（携带一次性查询参数 `auth_token`）时，代理解析校验后**直接转发并返回上游 `200` 响应**，同时下发分端口 `Set-Cookie`（`HttpOnly; SameSite=Lax`）与 `Referrer-Policy: same-origin`（规避跨站 iframe 重定向导致的 `SameSite=Lax` 拦截与入口 Token 经 `Referer` 泄漏）；注入页面的 Design Mode 桥接脚本使用独立随机生成的 `bridge_token` 与父窗口进行 `postMessage` 握手校验，与 Cookie/入口 `auth_token` 严格隔离。

---

## 4. WebSocket 实时通道（`backend/api/ws.py`）

### 4.1 `WS /ws/events` — 全局状态广播总线

- **队列与超时策略**：每条连接分配有界队列 `maxsize = 1024`（满队列丢弃最旧帧），单帧发送超时 `5.0s`。
- **服务端下发判别联合结构**（`WsEvent`，严格匹配 `type` 判别字段）：
  1. `{"type": "agent_status", "workspace_id": "ws-...", "payload": AgentSlotState}`
  2. `{"type": "task_updated", "workspace_id": "ws-...", "payload": TaskSpec}`
  3. `{"type": "task_deleted", "workspace_id": "ws-...", "payload": {"task_id": "string"}}`
  4. `{"type": "approval_required", "workspace_id": "ws-...", "payload": ApprovalRequest}`
  5. `{"type": "approval_resolved", "workspace_id": "ws-...", "payload": ApprovalRequest}`
  6. `{"type": "workspace_changed", "workspace_id": "ws-...", "payload": WorkspaceInfo}`
  7. `{"type": "workspaces_changed", "payload": WorkspacesSnapshotResponse}`

### 4.2 `WS /ws/terminal/{workspace_id}/{agent_id}` — 伪终端双向流通道

- **连接准入**：校验 `Origin`、`parent_pid` 与 `workspace_id` / `agent_id` 正则 `SAFE_ID_PATTERN` 且目标 `WorkspaceSession` 存在且未进入排空停机（不合规关闭码 `1008`）。
- **建连回放与推流**：建连立即发送该仓 `TerminalHub` 保存的最近历史输出快照（环形缓存上限 `128 KB` / `131_072` 字符）；随后通过有界队列（`maxsize = 256`）实时发送 UTF-8 原始 ANSI 文本块；卸载该仓时服务端主动优雅结束连接。
- **客户端上行 JSON 控制帧**（`TerminalClientFrame`）：
  - **输入帧**：`{"type": "input", "data": "<keystrokes>"}` — 经 `LineInputGuard` 检查命令提交行后再注入 PTY；
  - **尺寸同步帧**：`{"type": "resize", "cols": 120, "rows": 32}` — `cols` 与 `rows` 约束范围为 `1..1000` 整数。

---

## 5. 数据模型与校验规则字典

### 5.1 基础规则与枚举

- **`SafeIdStr` / `AgentIdStr`**：正则 `^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$`
- **`NonBlankStr`**：最小长度 1 且 `strip()` 后非空
- **`TaskStatus`**：`"PENDING" | "RUNNING" | "WAITING_APPROVAL" | "VERIFYING" | "COMPLETED" | "FAILED"`
- **`AgentStatus`**：`"IDLE" | "RUNNING" | "WAITING_APPROVAL" | "VERIFYING" | "STOPPED" | "FAILED"`
- **`RiskLevel`**：`"SAFE" | "REQUIRES_APPROVAL" | "BLOCKED"`
- **`CliPresetId`**：`"claude" | "codex" | "gemini" | "shell" | "custom"`

### 5.2 核心请求与响应字段参考

- **`OrchestratorConfig` / `StartOrchestratorRequest`**：
  - `agent_ids`: `SafeIdStr[]`（默认 `["agent-1", "agent-2"]`，1~4 项且不可重复）
  - `preset_id`: `CliPresetId`（默认 `"claude"`，禁止 `"shell"`）
  - `custom_cmd`: `string | null`（仅且必须当 `preset_id == "custom"` 时非空）
  - `auto_fix`: `boolean`（默认 `true`）
  - `task_timeout_sec`: `number`（默认 `900.0`，范围 `(0, 86400]`）
  - `verify_timeout_sec`: `number`（默认 `300.0`，范围 `(0, 86400]`）
- **`OpenWorkspaceRequest`**：`{ repo_root: NonBlankStr(<=4096) }`
- **`GitMetadataVersion`**：`{ instance: str (^[0-9a-f]{32}$), mount: int (1..2^53-1), sequence: int (1..2^53-1) }`（作为可选字段 `metadata_version?: GitMetadataVersion | null` 附带于 `WorkspaceInfo` 与 `WorkspaceSummary`）
- **`WorkspacesSnapshotResponse`**：`{ revision: int, workspaces: WorkspaceSummary[], active_workspace_id: string | null, recent_workspaces: string[] }`
- **`DesignAssets`**：`{ note: str (^\.harness/design-notes/dn-[0-9a-f]{12}\.md$), screenshot?: str (^\.harness/design-captures/cap-[0-9a-f]{12}\.png$) | null }`（禁止额外字段 `extra="forbid"`）
- **`CreateTaskRequest`**：`{ title: NonBlankStr(<=200), prompt: NonBlankStr(<=100000), design_assets?: DesignAssets | null, verify_cmd?: string | null (<=32768), depends_on?: SafeIdStr[] (<=32) }`
- **`RetryTaskRequest`**：`{ prompt?: NonBlankStr(<=100000) | null, verify_cmd?: string | null (<=32768) }`
- **`StartAgentRequest`**：`{ preset_id?: CliPresetId = "shell", custom_cmd?: string | null, use_worktree?: boolean = true, verify_cmd?: string | null }`（`preset_id == "custom"` 时必传非空 `custom_cmd`）
- **`ResolveApprovalRequest`**：`{ approved: boolean, allow_task_similar?: boolean = false }`
- **`PolicyCheckRequest`**：`{ workspace_id?: OptionalSafeId = null, agent_id: AgentIdStr, task_id?: OptionalSafeId = null, command: NonBlankStr(<=32768), cwd: NonBlankStr(<=4096) }`
- **`WorkspaceFileEntry`**：`{ name, rel_path, is_dir, size, is_sensitive, is_ignored }`
- **`WorkspaceFilesResponse`**：`{ root_label, worktree_id, current_rel_path, entries }`
- **`WorkspaceFilePreviewResponse`**：`{ rel_path, worktree_id, size, line_count, is_binary, redacted, truncated, language_hint, content, etag, mtime_ns, editable, readonly_reason }`
- **`WriteWorkspaceFileRequest`**：`{ path: NonBlankStr(<=4096), worktree_id?: SafeIdStr | null (空串拒 400 VALIDATION_ERROR), content: str(<=1MB), expected_etag?: str(<=128) | null, force_overwrite?: bool = false }`
- **`WriteWorkspaceFileResponse`**：`{ rel_path, worktree_id, size, line_count, etag, mtime_ns }`
- **`CreatePreviewSessionRequest`**：`{ target_url: NonBlankStr(<=2048) }`
- **`PreviewSessionInfo`**：`{ session_id: str, workspace_id: str, target_url: str, proxy_origin: str, proxy_url: str, session_token: str, created_at: str }`（`session_token` 仅用于 `postMessage` Design Mode 桥接校验，与入口/Cookie `auth_token` 隔离）
- **`ClosePreviewSessionResponse`**：`{ session_id: str, closed: bool = true }`
- **`LocalPortCandidate` / `PreviewPortsResponse`**：`LocalPortCandidate { port: int, url: str, label: str }`；`PreviewPortsResponse { ports: LocalPortCandidate[] }`
- **`CdpStatusResponse`**：`{ available: bool, browser_name: str | null = null, executable_path: str | null = null }`
- **`DesignViewport`**：`{ width: int (0..16384), height: int (0..16384) }`
- **`DesignBoundingRect`**：`{ x: float (-100000..100000), y: float (-100000..100000), width: float (0..100000), height: float (0..100000) }`
- **`DesignSourceHint`**：`{ file_name: str(<=1024), line_number?: int | null, column_number?: int | null, component_name?: str(<=256) | null }`
- **`CreateDesignNoteRequest`**：`{ page_url?: str(<=2048, 空串或合法 http/https URL) = "", viewport: DesignViewport, selector: NonBlankStr(<=2048), outer_html?: str(<=8192) = "", computed_styles?: dict[str(<=64), str(<=512)] (<=40项), bounding_rect: DesignBoundingRect, text_summary?: str(<=2000) = "", source_hint?: DesignSourceHint | null, console_errors?: str(<=1024)[] (<=20项), user_note: NonBlankStr(<=8000), session_id?: OptionalSafeId = null, include_screenshot?: bool = false, include_cdp_logs?: bool = false, scroll_x?: int (0..1000000) = 0, scroll_y?: int (0..1000000) = 0 }`
- **`DesignNoteResponse`**：`{ note_id: str, rel_path: str, terminal_prompt: str, task_title: str, task_prompt: str, screenshot_rel_path: str | null = null, cdp_console_errors: str[], cdp_network_errors: str[], capture_status: "skipped" | "captured" | "unavailable" | "failed" = "skipped", capture_warning: str | null = null }`

---

## 6. 外部 CLI Hook 接入规范

由内置预设启动的子进程环境变量自动注入以下变量（[presets.py](../../backend/core/presets.py)）：

- `HARNESS_API_URL`：后端回环基准地址（默认 `http://127.0.0.1:18420`）
- `HARNESS_CLIENT_HEADER`：固定 `"cli-hook"`
- `HARNESS_WORKSPACE_ID`：当前所属仓库确定性短 ID（`ws-<sha256[:12]>`）
- `HARNESS_AGENT_ID`：当前槽位 ID（如 `"agent-1"`）
- `HARNESS_TASK_ID`：仅自动编排任务存在（当前 `task_id`）
- `HARNESS_PROMPT_FILE`：仅自动编排任务存在（Prompt Markdown 文件路径）
- 环境变量清洗：启动 CLI 前自动移除 `CLAUDECODE`，防止嵌套探测冲突。

**调用示例**：

```bash
curl -sS -X POST "${HARNESS_API_URL:-http://127.0.0.1:18420}/api/policy/check" \
  -H "Content-Type: application/json" \
  -H "X-Harness-Client: ${HARNESS_CLIENT_HEADER:-cli-hook}" \
  -d '{
    "workspace_id": "'"${HARNESS_WORKSPACE_ID:-}"'",
    "agent_id": "'"${HARNESS_AGENT_ID:-agent-1}"'",
    "task_id": "'"${HARNESS_TASK_ID:-}"'",
    "command": "git push origin HEAD",
    "cwd": "'"$(pwd)"'"
  }'
```

响应示例：

```json
{
  "risk_level": "REQUIRES_APPROVAL",
  "allowed": true,
  "reason": "git push requires approval"
}
```
