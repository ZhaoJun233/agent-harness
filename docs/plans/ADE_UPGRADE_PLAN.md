# ADE_UPGRADE_PLAN.md — Agent Harness 向轻量本地 ADE 演进架构方案与分阶段实施计划

> **状态**：✅ 规划已定稿（2026-11-29 经 `/grill-me` 10 轮决策对齐；仅完成规划，尚未进入代码实施）
> **基线**：基于现有 Tauri v2（零业务 Rust）+ React 19 + Python 3.12 FastAPI + SQLite WAL 架构（参考 [ARCHITECTURE.md](../specs/ARCHITECTURE.md)、[API.md](../specs/API.md)、[CLEAN_CODE.md](../specs/CLEAN_CODE.md)）
> **范围**：① 多仓库同屏常驻 · ② 内置 CodeMirror 6 代码编辑器 · ③ 内置浏览器与可视化改 UI（Design Mode：C1 本地透明反向代理注入，C2 按需叠加本机 Edge/Chrome CDP 截图与 Console 采集）
> **明确不做**：远端 SSH / 移动端伴侣 / 多机分布式调度 / Redis / 后台常驻守护进程 / 文件树增删改名 / 内置 Dev Server 托管器

---

## 0. 已锁定核心决策矩阵（Q1–Q10）

| 编号 | 决策主题 | 锁定结论 |
| :---: | :--- | :--- |
| **Q1** | 多仓库同屏形态 | 多仓后台常驻 + 左栏同屏展开树 + 中栏聚焦当前仓 1~4 分屏（不混排、不拆多窗口，后续可平滑扩展跨仓 Pin） |
| **Q2** | 后台仓审批提醒 | 聚焦仓直接弹审批模态框；后台非聚焦仓不抢键盘焦点，顶栏/右上角展示醒目全局待审提示条 + 左栏对应仓库红点，点击一键切仓审批 |
| **Q3** | REST API 迁移策略 | 前后端一步到位迁至 `/api/workspaces/{ws_id}/...` 并清理废弃单仓前缀路由；仅保留全局端点（`/api/health`、`/api/workspace/browse`、`/api/presets`）与外部 `POST /api/policy/check`（新增可选 `workspace_id`，缺省回退聚焦仓兼容旧 Hook） |
| **Q4** | 关窗生命周期 | 保持关窗二次确认（汇总列出全部活跃仓库与 Agent 数量），确认后由 `--parent-pid` 看门狗强杀回收全部子进程树，不留后台守护进程 |
| **Q5** | 代码编辑器操作边界 | 基于 **CodeMirror 6**，聚焦打开/多 Tab 编辑/保存已有文本文件 + 选区与 Diff 行一键回流终端；不做文件树新建/重命名/删除与 Git 暂存；`.git/`、`.harness/` 与 `.env*`/密钥文件继续硬阻断 |
| **Q6** | 活跃 Worktree 写入策略 | 允许编辑运行中 Worktree + 顶栏黄色协同提示 + 后端强校验 SHA-256 `expected_etag` 乐观锁（外部修改返 `409` 提示重载或强制覆盖，绝不静默丢代码） |
| **Q7** | 预览目标服务连接 | 连接任意已运行的本机回环地址（`localhost:<port>` / `127.0.0.1:<port>`），提供历史与活跃端口快捷探测提示，不另建 Dev Server 托管器 |
| **Q8** | Design Mode 回流闭环 | 完整 UI 上下文与批注统一落盘 `<repo>/.harness/design-notes/<id>.md`（Git exclude 忽略），提供**“发往聚焦终端（默认不强按回车）”**与**“一键转为新任务”**双出口 |
| **Q9** | 编辑器与预览空间布局 | 归属右侧统一四标签面板（`代码编辑` / `变更 Diff` / `运行日志` / `页面预览`），拖拽最大宽放宽至 `75%` 视口 + 顶部一键“宽视图”临时收起左栏 + 预览桌面/平板/手机等比缩放 |
| **Q10** | 实施节奏 | 先对当前未提交加固改动执行 `verify.py` 并做本地基线提交（不 push），随后依次实施 Phase A → B → C1 → C2 |

---

## 1. 架构目标与不变红线

### 1.1 为什么继续留在现有技术栈
对比 `stablyai/orca`（Electron + `orca-data.json` + 独立 Daemon），本项目演进为轻量本地 ADE 时**无需迁移 Electron，也无需引入 Redis**：
- **宿主更轻**：Tauri v2 复用系统 WebView，内存与分发体量远低于 Electron；
- **状态更稳**：保留**每仓库独立 SQLite WAL**（`<repo>/.harness/blackboard.db`）+ OS 文件锁，比全局单 JSON 更抗并发冲突；
- **安全与验收闭环更强**：保留现有 DAG 原子抢单、Verify-on-Stop、1 轮自动回炉、PolicyProxy 命令网关与 Worktree 六重安全拆解。

### 1.2 演进期间继续死守的工程红线
1. **零业务 Rust**：`src-tauri/src/` 仅保留 `lib.rs` / `main.rs`（Sidecar 生命周期托管），绝不在 Rust 中实现代理、文件读写或子 WebView 业务逻辑。
2. **前后端四层单向依赖**：后端严守 `api -> core -> db -> models`；前端严守 `components -> hooks -> services -> types`。
3. **代码体量与复杂度门禁**：单文件 `<= 250` 行、函数参数 `<= 5`（含 `self`）、单类公开方法 `<= 5`、Ruff 圈复杂度 `<= 10`、Biome 认知复杂度 `<= 12`、严格 TypeScript（零 `any`）。
4. **本地安全基线不降级**：除公开健康端点外全量校验 `X-Harness-Client` 与 `X-Harness-Parent-Pid`；WS 严检白名单 Origin；文件写操作严守沙箱与防覆盖；浏览器预览代理严禁 SSRF 访问非本机回环地址。

### 1.3 需随实施同步修订的现有契约（确认方案后按阶段执行）
- **文档**：[ARCHITECTURE.md](../specs/ARCHITECTURE.md)（更新“范围外”条目）、[API.md](../specs/API.md)、[SPEC.md](../specs/SPEC.md)、[AGENTS.md](../../AGENTS.md)、[docs/README.md](../README.md)。
- **依赖**：
  - Phase B（前端）：最小化引入 `@codemirror/*` 套件（无需 WebWorker）。
  - Phase C1（后端）：将 [pyproject.toml](../../backend/pyproject.toml) 中已有的 `httpx` 从 `dev` 组提升至正式 `dependencies`（`websockets` 已随 `uvicorn[standard]` 安装）。
- **Tauri CSP**：Phase C1 在 [tauri.conf.json](../../src-tauri/tauri.conf.json) 中仅追加 `frame-src http://127.0.0.1:* http://localhost:*;`。

---

## 2. 升级后总体拓扑

```mermaid
flowchart TB
    subgraph UI["frontend/src (React 19 + Strict TS + CodeMirror 6 + xterm.js)"]
        Left["左栏: 多仓库常驻树\n(Workspace 1..N → Agents / Tasks)"]
        Mid["中栏: 1~4 分屏保活终端\n按 (workspace_id, agent_id) 隐藏保活"]
        Right["右栏: 统一四标签工作面板\n代码编辑(CM6) · 变更Diff · 运行日志 · 页面预览(Design Mode)"]
    end

    subgraph BE["backend/ (单进程 FastAPI · 127.0.0.1:18420)"]
        Reg["WorkspaceRegistry\n管理 N 个独立 WorkspaceSession"]
        Sess1["Session A (repo A)\nDrainGate · Lock · BlackboardDB\nOrchestrator · PolicyProxy · TerminalHub"]
        Sess2["Session B (repo B)\nDrainGate · Lock · BlackboardDB\nOrchestrator · PolicyProxy · TerminalHub"]
        Bus["全局 EventBus\n(所有事件附带 workspace_id)"]
        Proxy["PreviewProxyManager\n按会话绑定 127.0.0.1:<ephemeral_port>\n透明转发 HTTP/WS + HTML 注入桥接脚本"]
        Reg --> Sess1 & Sess2
        Sess1 & Sess2 --> Bus
    end

    UI == "REST / WS (X-Harness-Client + workspace_id)" ==> BE
    Right -. "iframe 加载 127.0.0.1:<ephemeral_port>\npostMessage 回传 DOM/CSS/源码位置" .-> Proxy
    Proxy == "仅限 loopback 转发" ==> DevSrv["本机目标 Dev Server\n(localhost:3000 / 5173 ...)"]
```

---

## 3. Phase A：多仓库同屏常驻架构设计

### 3.1 核心数据模型与持久化
- **`workspace_id` 生成规则**：对规范化真实仓库路径（Windows 统一大小写归一化）计算确定性短 ID：`ws-<sha256(norm_path)[:12]>`（完全符合 `SAFE_ID_PATTERN`），确保同一仓库跨重启拥有稳定 ID。
- **按仓独立数据库不变**：每个常驻仓库仍独占 `<repo>/.harness/blackboard.db` 与 `<repo>/.harness/workspace.lock`，彻底避免跨仓表锁竞争与脏数据耦合。
- **新增用户级常驻清单**：在 `%LOCALAPPDATA%\AgentHarness\`（POSIX `~/.agent-harness/`）新增 `open_workspaces.json`（复用 [recent_store.py](../../backend/core/recent_store.py) 的跨进程文件锁 + `os.replace` 原子写机制），记录 `{ open_roots: string[], active_root: string }`。
- **并发上限保护**：默认最多同时挂载 `MAX_OPEN_WORKSPACES = 8` 个常驻仓库，防止文件描述符与内存失控。

### 3.2 后端运行时容器升级（`WorkspaceRuntime` → `WorkspaceRegistry`）
- **隔离单元 `WorkspaceSession`**：每个打开的仓库对应一个 `WorkspaceSession`，内部经由独立的 `AsyncExitStack` 持有：
  - 独立的 `RequestDrainGate`（卸载仓库 A 时仅排空仓库 A 的在途请求，**零影响仓库 B 正在运行的 Agent**）；
  - 独立的 `WorkspaceLock`、`BlackboardDB`、`WorktreeManager`、`WorktreeService`、`TaskBoardService`、`SlotRegistry`、`PolicyProxy`、`TerminalHub`、`Orchestrator`；
  - 共享全局 `EventBus`，由轻量包装器自动在发出事件前注入 `workspace_id`。
- **为什么每仓独立 `TerminalHub` & `PolicyProxy` 优于全局单实例加复合键**：
  - 卸载某个仓库时，`AsyncExitStack.aclose()` 自动完整释放该仓全部终端历史缓冲（128KB×N）、待决审批 Future 与免问缓存，无残留泄漏风险；
  - 现有 [terminal_hub.py](../../backend/core/terminal_hub.py) 与 [policy.py](../../backend/core/policy.py) 内部逻辑几乎零侵入。
- **CLI Hook 多仓定位**：
  - [presets.py](../../backend/core/presets.py) 向子进程新增注入 `HARNESS_WORKSPACE_ID=<workspace_id>`；
  - `POST /api/policy/check` 请求体新增可选 `workspace_id: SafeIdStr | None = None`（缺省时回退匹配当前聚焦仓库，保持旧 Hook 脚本向后兼容）。

### 3.3 REST 与 WebSocket 契约演进
- **工作区管理端点**：
  - `GET /api/workspaces` → 返回全部常驻仓库列表（含各仓 `workspace_id`、`repo_root`、`branch`、`active_agents`、`orchestrator_running`、`pending_approvals`）、`active_workspace_id` 与 `recent_workspaces`；
  - `POST /api/workspaces`（`{ repo_root }`）→ 挂载并打开新仓库（已打开则幂等返回并聚焦），遇 `WorkspaceLock` 冲突返 `409`；
  - `POST /api/workspaces/{ws_id}/focus` → 更新默认聚焦仓库（**即使其他仓库有活跃 Agent 也允许自由切换聚焦**）；
  - `DELETE /api/workspaces/{ws_id}` → 卸载关闭该仓库（仅当该仓自身有活跃 Agent/编排运行中时返 `409`；最后一个仓库允许关闭回退或保留引导态）。
- **业务路由作用域化**：
  - 统一迁移至 `/api/workspaces/{ws_id}/tasks`、`/api/workspaces/{ws_id}/agents`、`/api/workspaces/{ws_id}/orchestrator/*`、`/api/workspaces/{ws_id}/worktrees/*`、`/api/workspaces/{ws_id}/approvals`、`/api/workspaces/{ws_id}/files`、`/api/workspaces/{ws_id}/file`；
  - 保留全局系统端点：`GET /api/health`（聚合返回 `workspaces_count`、`total_active_agents`、`active_workspace`）、`GET /api/workspace/browse`、`GET /api/presets`、`POST /api/policy/check`。
- **WebSocket 协议升级**：
  - `WS /ws/events`：所有业务事件新增 `workspace_id: str`，新增 `workspaces_changed`（工作区打开/关闭/聚焦变更）事件；
  - `WS /ws/terminal/{workspace_id}/{agent_id}`：按仓库与槽位双键路由至对应 `WorkspaceSession.terminal_hub`。

### 3.4 前端状态与界面演进
- **按仓分片状态机**：将 `useHarnessState` 重构为 `workspacesById: Readonly<Record<string, WorkspaceSlice>>` + `workspaceOrder: readonly string[]` + `activeWorkspaceId: string | null`；[snapshotSync.ts](../../frontend/src/hooks/snapshotSync.ts) 按 `workspace_id` 维护独立游标，防止多仓并发 WS 事件乱序。
- **左栏多仓库常驻树**：[WorkspaceSidebar.tsx](../../frontend/src/components/WorkspaceSidebar.tsx) 与 [WorkspaceTree.tsx](../../frontend/src/components/WorkspaceTree.tsx) 并列展示所有常驻仓库，每个仓库可独立展开/折叠其 `agent-1..N` 节点与状态圆点；顶栏“添加仓库”直接挂载为新节点而非销毁旧仓库；点击任意仓库或 Agent 节点切换中栏与右栏焦点。
- **跨仓终端保活**：`TerminalWorkspace` 将保活槽位键从 `agentId` 升级为 `${workspaceId}:${agentId}`，仅挂载已打开过或运行中的终端（避免开 5 个仓就瞬间创建 20 个空闲 xterm 实例），切换聚焦仓库时非当前仓运行中终端以 `hidden + inert` 持续保活、零断连。
- **后台非聚焦仓审批交互（Q2）**：当前聚焦仓库触发 `REQUIRES_APPROVAL` 时按既有逻辑直接弹出居中 `ApprovalModal`；后台非聚焦仓库触发审批时不强抢键盘焦点，在顶栏/右上角展示醒目的全局待审提示条（标注仓库名、Agent 与待审计数）并在左栏对应仓库节点亮起红点徽标，点击一键切至该仓查看终端上下文并审批。
- **关窗守卫增强（Q4）**：`useCloseGuard` 汇总全部常驻仓库的活跃 Agent 总数与各仓名称，关窗二次确认弹窗清晰列出受影响的仓库清单，确认关闭后由 `--parent-pid` 看门狗强杀回收全部进程树，不留后台守护进程。

---

## 4. Phase B：内置代码编辑器（CodeMirror 6）架构设计

### 4.1 前端依赖与编辑能力范围
- **选定依赖（零 Worker、零 CSP 修改）**：
  - 核心：`@codemirror/state`、`@codemirror/view`、`@codemirror/commands`、`@codemirror/language`、`@codemirror/search`；
  - 语言高亮：`@codemirror/lang-javascript`（含 TS/JSX/TSX）、`@codemirror/lang-python`、`@codemirror/lang-json`、`@codemirror/lang-css`、`@codemirror/lang-html`、`@codemirror/lang-markdown`、`@codemirror/lang-yaml`、`@codemirror/lang-rust`。
- **主题无缝联动**：封装纯函数模块 `frontend/src/types/editorThemes.ts`，直接消费 `index.css` 中现有的 `--bg-surface`、`--text-primary`、`--accent` 等双主题 CSS 变量，实现 Warm Obsidian Dark / Warm Paper Light 零闪烁切换。
- **多标签与编辑交互**：
  - 右侧面板 `文件预览` 升级为 **`代码编辑`**，支持多文件打开 Tab 栏（上限如 12 个，带未保存圆点 `●`、关闭未保存确认）、`Ctrl/Cmd+S` 保存、Markdown 切换排版预览；
  - **协同操作**：支持在编辑器内选中代码片段后点击**“发送到聚焦终端”**，自动格式化为 `@rel_path:Lstart-Lend` + 选区上下文并填入当前活跃 Agent 终端（复用 [shellPath.ts](../../frontend/src/types/shellPath.ts)）；同时在 `变更 Diff` 面板增加**点击具体 Diff 行一键带行号+片段回流终端**，补齐审查返工闭环。

### 4.2 后端安全写入契约与防并发覆盖设计
- **读接口增强**（`GET /api/workspaces/{ws_id}/file`）：
  - 在 `WorkspaceFilePreviewResponse` 新增：`etag: str | None`（文件内容 SHA-256 十六进制）、`mtime_ns: int | None`、`editable: bool`、`readonly_reason: str | None`（如 `"sensitive"` / `"binary"` / `"truncated"` / `"protected_dir"`）。
  - 文本编辑读取上限适度放宽至 `MAX_EDITABLE_BYTES = 512 KB`（超限仍只读截断预览，防止大文件卡死编辑器）。
- **新增写接口**（`PUT /api/workspaces/{ws_id}/file`，由新模块 `backend/core/workspace_file_write.py` 实现，保证单文件 `<= 250` 行）：
  - 请求体 `WriteWorkspaceFileRequest`：`{ path: str, worktree_id?: SafeIdStr | null, content: str, expected_etag: str | None, force_overwrite?: bool = False }`；
  - 响应体 `WriteWorkspaceFileResponse`：`{ rel_path: str, worktree_id: str | None, size: int, line_count: int, etag: str, mtime_ns: int }`。
- **五重安全护栏**：
  1. **路径与符号链接防越界**：复用 `_resolve_target_sync`，额外核验父目录与目标文件均 `is_relative_to(base_root)` 且目标自身不是指向外部的 symlink；
  2. **敏感与系统目录硬阻断**：硬拒绝写入 `.git/`、`.harness/`；命中 `is_sensitive_filename`（`.env*`/`*.pem`/`*.key`/`id_rsa*` 等）直接返 `403 FORBIDDEN`；
  3. **乐观锁防覆盖 Agent 修改（核心）**：写入前重新计算磁盘当前 SHA-256；若与 `expected_etag` 不一致且 `force_overwrite=False`，返回 `409 CONFLICT`（错误消息明确提示外部/Agent 已修改）；前端在编辑器顶部弹出非阻塞冲突栏，提供**“重新加载磁盘版本 / 保留本地强制保存”**两个明确选项；
  4. **原子落盘**：在目标同级目录写入 `.harness-edit-<uuid>.tmp` 后执行 `os.replace`（保留原文件权限位），杜绝半写文件损坏 Agent 编译或测试；
  5. **体积与内容安全**：单次写入上限 `1 MB`，拒绝含 `\x00` 二进制载荷；若当前打开的是某正在 `RUNNING` 的 Agent Worktree，编辑器顶栏常驻黄色提示“该隔离区正由 `agent-N` 运行中，保存时将校验冲突”。

---

## 5. Phase C：内置浏览器与可视化改 UI（Design Mode）架构设计

### 5.1 为什么采用“独立临时端口反向代理 + 脚本注入”（Phase C1）
- 直接 `<iframe src="http://localhost:3000">` 会被浏览器同源策略（SOP）阻断，无法访问内部 DOM/CSS，且目标站点常见 `X-Frame-Options: DENY`；
- 若走 `127.0.0.1:18420/api/proxy/<id>/...` 子路径代理，Vite/Next.js 等前端框架的根路径资源（`/@vite/client`、`/src/main.tsx`、根路径 HMR WS）会产生大量 URL 重写脆弱点；
- **最优解法**：后端 `PreviewProxyManager` 为每个活跃预览会话在 `127.0.0.1` 绑定一个**独立临时本地端口**（`127.0.0.1:<ephemeral_port>`），与目标本机开发服务（如 `http://127.0.0.1:5173` 或 `http://localhost:3000`）做**根路径 1:1 透明 HTTP + WebSocket 反向代理**，同时仅在 `text/html` 响应注入轻量 `design-mode-bridge.js`。

### 5.2 Phase C1 后端代理架构与安全防线
- **模块拆分（严格 `<= 250` 行）**：
  - `backend/core/preview_proxy.py`：`PreviewProxyManager`（随 `WorkspaceRuntime`/应用 lifespan 统一关闭，管理会话创建、端口绑定、生命周期清理，上限最多 `4` 个并发预览代理）；
  - `backend/core/preview_forwarder.py`：HTTP 请求透传（`httpx.AsyncClient`，禁用自动跟随跳转到外网）、响应头清洗（仅剥离 `X-Frame-Options` 与 CSP `frame-ancestors`）、gzip/br 解压与 `text/html` 末尾注入、WebSocket（含 Vite/Webpack HMR）双向转发；
  - `backend/core/preview_bridge_js.py`：内置无外部依赖的 `design-mode-bridge.js` 常量脚本与版本指纹；
  - `backend/api/routes_preview.py`：预览会话 REST 端点（`POST /api/workspaces/{ws_id}/preview/sessions`、`GET ...`、`DELETE .../{session_id}`）。
- **四重安全护栏**：
  1. **严格回环白名单（防 SSRF）**：仅允许代理 `http://127.0.0.1:<port>`、`http://localhost:<port>`、`http://[::1]:<port>`（禁止非本机 IP、禁止 `file://`、禁止 30x 重定向跳出回环地址；且禁止指向 Harness 自身 `18420` 端口防自循环）；
  2. **会话 Token 鉴权**：创建会话返回 `proxy_url`（如 `http://127.0.0.1:<ephemeral>/?__harness_preview_token=<nonce>`）与 `session_token`；代理端首次校验后种 `HttpOnly; SameSite=Lax` Cookie 并 302 去掉 URL token，阻止同机无关进程白嫖代理；
  3. **跨窗口 `postMessage` 强校验**：注入脚本与父窗口通信必须携带匹配 `session_token` 且双向严格比对 `event.origin`；
  4. **Tauri CSP 最小放宽**：[tauri.conf.json](../../src-tauri/tauri.conf.json) 仅增加 `frame-src http://127.0.0.1:* http://localhost:*;`，绝不开放外网源。

### 5.3 Design Mode 采集协议与回流 Agent 终端闭环
- **注入探针行为（仅开启 Design Mode 时拦截点击，关闭时 100% 透明不干扰页面操作）**：
  1. **悬浮拾取**：在目标页内叠加 `pointer-events: none` 高亮选框，实时显示 `<tag>.<class>` 与 `width × height`；
  2. **点击锁定 & 层级导航**：点击元素后锁定选框，支持在父/子元素间上下微调（对应键盘 `↑/↓` 或面包屑条）；
  3. **结构化上下文采集**：
     - `pageUrl`、`viewport: { width, height }`；
     - `selector`（优先 `data-testid` / `#id` / 语义路径）与截断后的 `outerHTML`（默认上限 `2 KB`）；
     - `computedStyles`（精选布局/间距/字体/配色/边框/定位 20+ 关键属性，过滤无关默认值以节省 Agent Token）；
     - `boundingRect` 与可见文本摘要；
     - **框架源码定位提示**（Best-effort）：若目标页为 React/Vue 开发态，自动尝试读取 `__reactFiber$` 的 `_debugSource`（`fileName:lineNumber`）或 `data-source-loc`；
     - **轻量错误摘要**：自动捕获最近 `10` 条 `window.onerror` / `unhandledrejection` / `console.error`。
- **统一落盘与双出口回流（Q8）**：
  - 用户在右侧 `页面预览` 下方的批注栏输入修改意图后，后端经 `POST /api/workspaces/{ws_id}/preview/design-note` 将完整 DOM/CSS/源码定位/页面报错与批注统一落盘为 `<repo>/.harness/design-notes/<id>.md`（写入 `.git/info/exclude` 忽略），彻底避免长文本粘贴阻塞 PTY；
  - 前端提供双出口按钮：① **主出口“发往当前聚焦终端”**（向终端输入框注入极简引用指令，**默认不强按回车**，方便补充说明后再发）；② **次出口“转为新建任务”**（自动打开 `TaskFormModal` 并预填标题与设计批注引用，交由编排器在独立 Worktree 执行并自动验收）。

### 5.4 Phase C2（二期可选增强）：按需叠加本机 Edge/Chrome CDP 像素截图与完整日志
- **触发方式**：保持 Phase C1 原生流畅交互为主；仅当用户在 Design Mode 中点击**“附带像素截图”**或开启“深度 Console/Network 捕获”时，后端按需调用本机已有浏览器（Windows 自动探测系统预装 `msedge.exe` / `chrome.exe`，macOS/Linux 探测 Chrome/Chromium，**零安装包体积增长**）。
- **核心模块**：`backend/core/cdp_capture.py`（纯异步启动一次性或短租约 headless CDP 实例，执行 `Page.navigate` → 按 `selector`/`boundingRect` 调用 `Page.captureScreenshot(clip=...)` 落盘 `<repo>/.harness/design-captures/<id>.png`，并收集 `Runtime.consoleAPICalled` 与 `Network.loadingFailed`）。
- **与 Agent 协同**：将 PNG 本地路径追加写入 `.harness/design-notes/<id>.md`，供支持图片读取的 CLI Agent（Claude Code / Codex / Gemini CLI）直接结合真实像素画面与 DOM/CSS 定位修复视觉问题。

---

## 6. 前端工作台信息架构升级

- **左侧栏（`240–420px` 可调宽）**：
  - 顶部：常驻仓库树（支持 `+ 打开仓库`、每个仓库可展开各自 Agent 槽位、显示活跃徽标与右键卸载）；
  - 下半区：当前聚焦仓库的可折叠任务队列（DAG 依赖、状态统计、新建/重试/删除）。
- **中间主区（自适应）**：
  - 当前聚焦仓库的 1~4 分屏保活终端（非聚焦仓库中仍在运行的 Agent 后台隐藏保活，左栏实时闪烁状态与审批角标）。
- **右侧统一四标签面板（最大拖拽宽放宽至 `75%` 视口 + 顶部一键“宽视图”临时收起左栏并扩至 ~60% 宽）**：
  1. **`代码编辑`**：目录树 + 主仓/Worktree 源切换 + 多文件 Tab + CodeMirror 6 编辑器 + 选区发终端；
  2. **`变更 Diff`**：文件变更列表 + Unified Diff 查看 + 点击行一键带批注发终端 + 一键合并/删除 Worktree；
  3. **`运行日志`**：任务跨轮次日志与 ANSI 清洗视图；
  4. **`页面预览`**：地址栏（附本机端口快捷选择）+ 刷新 + 视口预设（桌面/平板/手机等比缩放）+ `Design Mode` 开关 + 选中元素检查卡片与批注双出口（发往聚焦终端 / 转为新任务）。

---

## 7. 分阶段实施路线图与验收门槛

每个阶段独立成闭环，**上一阶段全量通过 `uv run --project backend python scripts/verify.py`（退出码 `0`）且人工实测验收后，再进入下一阶段**。

| 阶段 | 核心交付范围 | 新增/调整关键模块 | 关键测试与验收门槛 |
| :--- | :--- | :--- | :--- |
| **Phase A**<br>多仓库同屏常驻 | `WorkspaceRegistry` + 每仓独立 `Session/DrainGate/DB/Hub/Policy`；`open_workspaces.json`；`/api/workspaces/*` 与双键终端 WS；左栏多仓常驻树与跨仓 PTY 保活 | 后端：`core/workspace_registry.py`、`core/workspace_session.py`、`core/open_workspaces_store.py`、`api/routes_workspaces.py`<br>前端：`hooks/useMultiWorkspaceState.ts`、`components/WorkspaceTree.tsx`、`services/apiClient.ts`、`services/wsClient.ts` | ① 同时打开 2 个 Git 仓库，仓 A 跑 Agent 期间自由切换看仓 B 并启动仓 B 任务，仓 A 终端零断连、日志与 DB 零串味；② 关闭空闲仓 B 不影响仓 A；③ 关窗守卫汇总全部活跃仓；④ `verify.py` 全绿 |
| **Phase B**<br>内置代码编辑器 | `GET .../file` 补 `etag/mtime_ns`；`PUT .../file` 安全写入 + 乐观锁 `409`；CodeMirror 6 集成 + 双主题 + 多 Tab + 冲突处理条；编辑器选区 & Diff 选行回流终端 | 后端：`core/workspace_file_write.py`、`models/requests.py`、`api/routes_workspace.py`<br>前端：`types/editorThemes.ts`、`hooks/useCodeEditor.ts`、`components/CodeEditorPane.tsx`、`components/EditorTabBar.tsx` | ① 路径越界/symlink/`.git`/`.harness`/`.env*` 写入全拦 `403`；② 模拟 Agent 外部修改同一文件后保存必返 `409` 并弹出冲突提示；③ 双主题语法高亮清晰、大文件/二进制降级只读；④ `verify.py` 全绿 |
| **Phase C1**<br>内置浏览器与 Design Mode（代理注入） | 独立本地临时端口透明代理（HTTP + HMR WS）；SSRF 白名单与 Token 鉴权；HTML 注入 `design-mode-bridge.js`；Tauri CSP 最小放宽；右侧 `页面预览` 标签 + 元素拾取 + 批注回流终端 | 后端：`core/preview_proxy.py`、`core/preview_forwarder.py`、`core/preview_bridge_js.py`、`api/routes_preview.py`<br>前端：`types/designMode.ts`、`hooks/usePreviewSession.ts`、`components/PreviewBrowserTab.tsx`、`components/DesignSelectionCard.tsx`<br>外壳：`src-tauri/tauri.conf.json`（仅 `frame-src`） | ① 对非 loopback URL（外网/内网 IP/自身 18420 端口）请求必拦 `403`；② 实测挂载本地 Vite React 应用：HMR 热更新正常、开启 Design Mode 可拾取任意按钮拿到 selector + 样式 + 文本并一键注入聚焦终端；③ 卸载仓库或关闭应用自动回收全部临时代理端口；④ `verify.py` 全绿 |
| **Phase C2**<br>CDP 像素截图与完整日志（可选二期） | 本机 Edge/Chrome 探测与按需 CDP 局部截图（`.harness/design-captures/*.png`）+ 完整 Console/Network 错误附带写入 `.harness/design-notes/*.md` | 后端：`core/cdp_capture.py`、`api/routes_preview.py`<br>前端：`components/DesignSelectionCard.tsx` | ① Windows 系统预装 Edge 零额外安装即可成功截取选中元素局部 PNG；② 本机无浏览器时优雅降级为 C1 纯文本上下文，不报错阻塞；③ `verify.py` 全绿 |

---

## 8. 风险清单与前置缓解策略

| 风险项 | 影响 | 缓解措施 |
| :--- | :--- | :--- |
| **多仓并发下全局 WS 事件串仓或错删任务** | 严重逻辑 bug | Phase A 首步即在 `models/ws.py` 强制所有业务事件携带 `workspace_id`，后端单测覆盖双仓并行发布与单仓卸载，前端 `snapshotSync` 按仓隔离游标 |
| **编辑器与活跃 Agent 同时写同一文件** | 覆盖 Agent 产出 | `PUT .../file` 强制 `expected_etag` 校验 + 原子 `os.replace`；活跃 Worktree 顶栏显式提示；冲突绝不静默覆盖 |
| **预览代理成为本机 SSRF 跳板或泄露端口** | 本地安全风险 | 严格限制上游仅 `127.0.0.1`/`localhost`/`[::1]` 且禁用跨主机重定向；代理监听仅绑 `127.0.0.1` + 会话 Token 校验；应用退出强制关闭所有代理 socket |
| **单文件/参数/复杂度突破 `verify.py` 红线** | 门禁失败 | 坚持垂直拆文件（如 `preview_proxy` / `preview_forwarder` / `preview_bridge_js` 三分、`workspace_files` 与 `workspace_file_write` 读写分离），多字段参数统一收敛为冻结 Pydantic `BaseModel` |
| **引入 CodeMirror 6 导致首屏体积暴涨** | 启动变慢 | 在 `CodeEditorPane` 使用 `React.lazy` 懒加载 CodeMirror 语言包，不拖慢冷启动与终端首屏渲染 |
