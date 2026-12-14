# LOCKBAY_MIGRATION_PLAN.md — Lockbay 架构迁移、规范文档同步与六层工程验证计划

> 📋 **文档状态**：规划已定稿落盘（2026-12-09；整合上游《Lockbay 相关规范文档更新说明》、当前仓库基线对齐补充与六层工程验证体系；仅落盘计划文档，尚未进入代码实施；Phase 0 同步归档为 `docs/specs/DOC_MIGRATION_GUIDE.md`）
>
> **基线（v1 `agent-harness` @ `a4b21e8`）**：基于 Tauri v2（零业务 Rust）+ React 19 + Python 3.12 FastAPI + SQLite WAL，已完成多仓同屏常驻 ADE、CodeMirror 6 受控代码编辑、本机回环预览代理 / 按需 CDP 捕获（见 [ADE_UPGRADE_PLAN.md](./ADE_UPGRADE_PLAN.md)）及 Hairline 自由工作台升级（见 [FRONTEND_UX_POLISH_PLAN.md](./FRONTEND_UX_POLISH_PLAN.md)）。
>
> **目标（v2 `Lockbay`）**：演进为纯 Rust 常驻守护进程（`lockbayd`）+ Cargo Workspace 四层单向隔离 + `lockbay` CLI 驱动的 Local-first 个人 Agent 运行时中枢与多舱安全工作台，并同步建成适配 AI Agent 高频协作的六层工程验证体系。

---

## 一、背景、定位升级与目标拓扑

随着项目由 `agent-harness` 升级并更名为 **Lockbay**，产品定位从「Python Sidecar 驱动的多 CLI 编码编排工作台」演进为「纯 Rust 常驻守护进程（`lockbayd`）驱动的 Local-first 个人 Agent 运行时中枢与多舱安全工作台」：

- **双空间模型**：从单一多仓 Git 编码编排扩展为 `GitWorkspace`（Worktree 隔离 + DAG 编排 + 代码编辑 + 页面预览）与 `PersonalWorkspace`（原生 LLM、全局长期记忆、后台 Cron、远程 IM 审批与聚合 MCP 网关）并存。
- **目标四层编译期架构**：

```mermaid
flowchart TB
    subgraph Shell["前端与桌面薄壳（零核心业务）"]
        Tauri["src-tauri/（窗口 · 托盘 · 凭证注入 · 拉起/探活 lockbayd）"]
        FE["frontend/（React 19 · Strict TS · xterm.js · CodeMirror 6 · Zod）"]
    end

    subgraph Daemon["crates/（Pure Rust Cargo Workspace · 四层单向依赖）"]
        Edge["接入与传输层\nlockbay-daemon (127.0.0.1:18420 · REST/WS · Bearer Token)\nlockbay-cli (lockbay CLI · Hook 网关 · trace/backup)"]
        RT["运行与调度层\nlockbay-runtime (WorkspaceRegistry · DAG · PTY/ConPTY · 反向代理 · CDP · Cron · IM · MCP · 仿真驱动)"]
        Store["持久化与审计层\nlockbay-store (SQLite WAL · memory.db · audit.db · open_workspaces · FileLock)"]
        Core["纯领域与策略核（零 IO / 零框架依赖）\nlockbay-core (精化类型 · Typestate · 三级气闸 · 路径沙箱 · DAG 状态机 · 成本熔断 · Provenance)"]
        Edge --> RT --> Store --> Core
        Edge --> Core
        RT --> Core
    end

    Tauri -. "js_init_script / 探活" .-> Edge
    FE == "HTTP REST + WS（Bearer Token + Origin 校验）" ==> Edge
```

- **明确非目标（Non-Goals）**：
  - 不做云端多租户 SaaS 服务；
  - 不盲目堆砌 20+ IM 适配器，只做高频核心网关；
  - 不强行纯 Rust 重写浏览器等重生态脏活（CDP 继续按需复用本机 Edge/Chrome）；
  - 不引入 Lean / Coq 证明助手，也不对常规 CRUD 滥用重型形式化验证。

---

## 二、规范文档与工程配置全景更新清单（含漏项补齐与路径纠偏）

对照当前仓库真实文件树，原上游清单遗漏了根目录契约、索引、真实运维手册及自动化架构门禁，且误写了不存在的 `docs/specs/DEV_WORKFLOW.md`。完整同步清单如下：

| 文档 / 配置文件 | 当前状态（v1 `agent-harness`） | 更新摘要（v2 `Lockbay`） | 同步时机 | 优先级 |
| :--- | :--- | :--- | :---: | :---: |
| [docs/specs/BUSINESS.md](../specs/BUSINESS.md) | 仅覆盖多仓 Git 编码编排与终端预览 | 升级为 `GitWorkspace` + `PersonalWorkspace` 双空间模型；纳入原生 LLM、全局长期记忆、后台 Cron 与远程 IM 审批（**前置输入**：替换前须先备齐新版正文入库） | Phase 0（立即替换） | **P0** |
| [docs/specs/ARCHITECTURE.md](../specs/ARCHITECTURE.md) | 约束「零业务 Rust + PyInstaller Sidecar」与 `backend/` 四层依赖 | 重写为 Cargo Workspace 四层单向依赖；补齐控制面鉴权与脱敏、进程树回收、成本熔断、记忆防污染与聚合 MCP 网关（**前置输入**：替换前须先备齐新版正文入库） | Phase 0（立即替换） | **P0** |
| [docs/specs/CLEAN_CODE.md](../specs/CLEAN_CODE.md) | 仅约束 Python 与 TypeScript 代码红线 | 扩展至 Rust（`.rs <= 250` 行、参数 `<= 5`、公开方法 `<= 5`、`clippy -D warnings`）、精化类型/深模块约束及 `lockbay-core` 零 IO/框架依赖红线 | Phase 0（立即更新） | **P0** |
| [AGENTS.md](../../AGENTS.md) | 根目录最高开发契约；硬编码「零业务 Rust 铁律」「Python Sidecar」与 `backend/` 规范 | **必须与 `ARCHITECTURE.md` 同批更新**（上游清单漏项）：废除全局零业务 Rust（仅对 `src-tauri/` 保留薄壳边界），切换为 `crates/` 四层依赖与 `lockbayd` / `xtask` 开发契约 | Phase 0（立即更新） | **P0** |
| [docs/specs/SPEC.md](../specs/SPEC.md) & [docs/README.md](../README.md) | 全仓总规格索引与文档中心目录；且 [ci.yml](../../.github/workflows/ci.yml) 硬编码巡检核心文档链接 | 上游清单漏项：Phase 0 在 `docs/README.md` 登记 `DOC_MIGRATION_GUIDE.md` 并同步 `SPEC.md` 拓扑；Phase 1 在 CI 链接巡检清单补入新规范文档 | Phase 0 / 1 | **P0** |
| `docs/specs/DOC_MIGRATION_GUIDE.md` | 尚未归档入库 | 由本计划提炼迁移规范正式归档入库，作为跨阶段文档与命名对照基线 | Phase 0（归档入库） | **P0** |
| [scripts/verify.py](../../scripts/verify.py) & [test_architecture_fe_rust.py](../../backend/tests/test_architecture_fe_rust.py) | 强依赖 `uv --project backend`，并将任何 Rust 业务代码判为违规 | Phase 0 将 `test_tauri_zero_business_rust()` 拆为「`src-tauri/` 薄壳守卫 + `crates/` 四层守卫」；逐步引入 `cargo xtask` 分层门禁并在删 `backend/` 后解除 `uv` 依赖 | Phase 0 / 1 | **P0** |
| [docs/specs/API.md](../specs/API.md) | 33 个 REST 端点 + 2 条 WS 契约（`X-Harness-Client` + `X-Harness-Parent-Pid` 鉴权） | Phase 1a 保持协议 100% 兼容；Phase 1b 补控制面 Bearer Token / WS 短时票据 / `Host`/`Origin` 规范；Phase 2–3 增量补充 Agent 探测、MCP、记忆与 Cron 接口 | Phase 1 补鉴权，Phase 2–3 增量扩展 | **P1** |
| [docs/operations/OPERATIONS.md](../operations/OPERATIONS.md) & [docs/operations/README.md](../operations/README.md) | 真实运维与构建 Runbook（上游误写为 `docs/specs/DEV_WORKFLOW.md`） | **纠偏路径为 `OPERATIONS.md`**：Phase 0 补 Rust MSRV 与 [scripts/dev.py](../../scripts/dev.py) `--rust-backend` 调试说明；Phase 1 验收后删除 PyInstaller Sidecar 章节，切换 `lockbayd` / `lockbay` 构建与排障手册 | Phase 0 / 1 | **P1** |
| [README.md](../../README.md) | `agent-harness` 介绍、徽章与 Python 启动指引 | 更名为 Lockbay；更新架构定位图、双后端开发模式说明及 Rust Toolchain 构建指引 | Phase 1 验收后全量切换 | **P1** |
| [ci.yml](../../.github/workflows/ci.yml) & [release.yml](../../.github/workflows/release.yml) | CI 仅缓存 `src-tauri -> target` 并执行 `verify.py`；Release 走 PyInstaller Sidecar | Phase 0 扩展 Rust 缓存至 Cargo Workspace 与 `xtask`；Phase 1 验收后 `release.yml` 切换原生 `lockbayd` + `lockbay` 二进制随 Tauri 打包 | Phase 0 / 1 | **P1** |
| `docs/specs/SECURITY.md` | 散落在 `BUSINESS.md` 与 `API.md` 中 | 独立沉淀控制面 Token 权限（`0600` / Win32 ACL）、`keyring` 凭证托管、三级气闸与 Secret Redaction 规范（同步接入 `ci.yml` 链接校验） | Phase 1 末期 | **P2** |

---

## 三、全局术语、目录、契约与桌面标识迁移对照

在修改任何规范文档、脚本、环境变量或代码标识符时，统一遵循以下对照与过渡期兼容性约定（补充了原稿缺失的既有用例目录、正则契约、前端存储与 Tauri 标识）：

| 类别 | 当前真实命名（v1 `agent-harness`） | 目标命名（v2 `Lockbay`） | 过渡期兼容与迁移规则（Phase 1–2） |
| :--- | :--- | :--- | :--- |
| **产品名称** | `agent-harness` / `Agent Harness` | `Lockbay` | 历史变更记录保留旧名，新文档与新 UI 统一使用 Lockbay |
| **守护进程 / 后端** | `backend/` + PyInstaller Sidecar | `lockbayd`（`crates/lockbay-daemon`） | 保持默认监听 `127.0.0.1:18420` |
| **命令行工具** | 无独立 CLI（依赖 `curl` 调 Hook） | `lockbay`（`crates/lockbay-cli`） | 兼容既有 `curl` 脚本调用方式，并新增 `trace` / `backup` 等命令 |
| **用户级全局数据目录** | **已真实存在**：Windows `%LOCALAPPDATA%\AgentHarness\` · POSIX `~/.agent-harness/`（存 `open_workspaces.json`、`recent_workspaces.json`、`workspace/`） | `~/.lockbay/`（Windows `%USERPROFILE%\.lockbay\` 或统一规范目录；新增 `memory.db`、`audit.db`、`daemon.token`、`daemon.lock`、`config.toml`、`policy.toml`、`agents.d/*.toml`） | **首次启动自动探测旧目录**：只读迁移/导入 `open_workspaces.json` 与 `recent_workspaces.json`，保留旧目录备份不强删 |
| **仓内局部运行目录** | `<repo>/.harness/`（`blackboard.db`、`worktrees/`、`env-links/`、`prompts/`、`logs/`、`design-notes/`、`design-captures/`、`workspace.lock`） | `<repo>/.lockbay/` | 启动时只读兼容/按需迁移旧 `.harness/`；清理 `.harness/worktrees/` 时严守先拆 Windows Junction / Symlink 指针红线 |
| **设计附件路径正则** | [API.md](../specs/API.md) `DesignAssets` 锁定 `^\.harness/design-(notes\|captures)/...` | `^\.lockbay/design-(notes\|captures)/...` | 过渡期校验正则同时放行 `^\.(lockbay\|harness)/...`，保证旧任务重试与附件读取不断链 |
| **Git `info/exclude`** | `--git-common-dir/info/exclude` 仅写入 `.harness/` | 同时写入 `.lockbay/` 与 `.harness/` | 迁移完成前双写忽略规则，防止隔离区/批注文件意外入库 |
| **环境变量前缀** | `HARNESS_*`（`HARNESS_API_URL`、`HARNESS_WORKSPACE_ID` 等） | `LOCKBAY_*` | 优先读取 `LOCKBAY_*`，未设置时回退读取 `HARNESS_*` |
| **Hook 客户端与归属头** | `X-Harness-Client`（`desktop-ui` / `cli-hook`）、`X-Harness-Parent-Pid` | `X-Lockbay-Client`（配合 `Authorization: Bearer <token>`） | 网关同时放行新旧 Client Header，均须配合控制面 Token 校验（Phase 1a 兼容模式除外） |
| **前端环境变量与注入全局** | `VITE_HARNESS_API_URL`、`window.__HARNESS_EXPECTED_PARENT_PID__` | `VITE_LOCKBAY_API_URL`、Tauri 运行时内存注入 Token | Phase 1b 在 `frontend/src/services/` 统一兼容读取 |
| **前端 `localStorage` 键** | `ah.layoutPrefs.v2`、`useThemePreference`、`useAgentAliases` 对应键 | 迁移至 `lockbay.*` 命名空间 | 首次加载自动读取旧键并平滑迁移，严禁重置用户已配置的分屏比例与 Agent 别名 |
| **桌面壳包名与标识** | [tauri.conf.json](../../src-tauri/tauri.conf.json)：`productName: "Agent Harness"`、`identifier: "com.agentharness.desktop"`、`externalBin: "binaries/agent-harness-backend"`；[Cargo.toml](../../src-tauri/Cargo.toml)：`name = "agent-harness"` | `productName: "Lockbay"`、`identifier: "com.lockbay.desktop"`、移除 PyInstaller Sidecar 或改绑 `lockbayd` | 更改 `identifier` 会改变系统 WebView 存储根目录，必须在 Phase 1 切换前连同 `localStorage` 导入机制一次性定稿 |

---

## 四、重点规范文档修改细则与核心架构盲点化解

### 4.1 `docs/specs/BUSINESS.md` & `docs/specs/ARCHITECTURE.md`

- **`BUSINESS.md`（Phase 0 替换）**：纳入 `GitWorkspace` + `PersonalWorkspace` 双空间模型，明确 Non-Goals（不做云端 SaaS、不卷 20+ IM 适配器、不强行纯 Rust 重写重生态工具），确立「安全气闸 + 硬核工作台 + 个人常驻底座 + Windows 原生一等公民」产品边界。
- **`ARCHITECTURE.md`（Phase 0 替换）**：
  - 废除全仓「零业务 Rust + PyInstaller Sidecar」旧规，改为 Cargo Workspace 四层编译期单向依赖；
  - 补全控制面自身安全（随启动轮换 Bearer Token、`Host`/`Origin` 白名单、`keyring` 托管、日志与上下文 `SecretRedaction`）；
  - 补全跨平台底层不变量（Windows Job Object / Unix 进程组、单实例锁 `~/.lockbay/daemon.lock` 与启动对账、无提权 NTFS Directory Junction 创建与拆解）；
  - 补全成本账本、死循环熔断器与长期记忆 Provenance 防污染机制。

### 4.2 `docs/specs/CLEAN_CODE.md` 与架构门禁改造（锁定统计口径）

在保持原有 Python / TypeScript 规范基础上，补充 Rust 专项红线并解决原稿待定口径问题：

1. **体量与签名红线**：
   - `.rs` 单文件有效代码 **`<= 250` 行（明确排除文件内 `#[cfg(test)]` 单元测试模块，与现有 `frontend/tests/` 豁免口径一致）**；测试代码仍受 `clippy -D warnings` 与 `rustfmt` 约束；
   - 单函数参数 **`<= 5` 个（含 `self` / `&self` / `&mut self`）**；
   - 单 `impl` 块或模块对外暴露 `pub fn` **`<= 5` 个**（豁免 `new`、`Default::default`、`From`/`TryFrom`/`Display` 等标准 Trait 实现与只读 getter）；
   - **反浅层拆文件原则**：禁止为凑 250 行上限强行拆出无语义的「透传胶水模块」，应通过小公共接口封装完整复杂度（深模块）。
2. **Rust 静态与依赖红线**：
   - 强制通过 `cargo fmt --check` 与 `cargo clippy --workspace --all-targets -- -D warnings`；
   - 库代码（`crates/` 非测试路径）通过 `[workspace.lints.clippy]` 禁用 `.unwrap()`、`.expect()`、`todo!`、`dbg!` 与裸 `println!`，统一使用 `thiserror` 领域错误与 `?` 向上传播；
   - `crates/lockbay-core/Cargo.toml` **严禁出现** `tokio`、`axum`、`sqlx`、`reqwest`、`rmcp` 等 IO / 传输 / 框架依赖，由门禁解析 `cargo metadata --no-deps` 自动强检。
3. **重塑门禁测试与扫描器**：
   - Phase 0 将 [test_architecture_fe_rust.py](../../backend/tests/test_architecture_fe_rust.py) 中的 `test_tauri_zero_business_rust()` 拆为两条独立门禁：**`src-tauri/` 薄壳守卫**（允许探活/拉起 `lockbayd` 与读凭证，仍禁写 SQL/PTY/业务路由）+ **`crates/` 四层单向依赖守卫**；
   - 演进 [scripts/verify.py](../../scripts/verify.py) 接入轻量 `syn` / `cargo xtask` AST 扫描；在 Phase 1 末期删除 `backend/` 后，解除对 `uv --project backend` 的依赖。

### 4.3 化解 Phase 1「前端零改动」与「Bearer Token 鉴权」的直接冲突

核对现有代码确认两处客观冲突：
1. [apiTransport.ts](../../frontend/src/services/apiTransport.ts) 当前仅附带 `X-Harness-Client` 与 `X-Harness-Parent-Pid`，**未携带 `Authorization: Bearer` 请求头**，且强制校验 `GET /api/health` 返回 `app === "agent-harness"`（否则判为 `PORT_CONFLICT`）；
2. [wsClient.ts](../../frontend/src/services/wsClient.ts) 使用浏览器原生 `new WebSocket(url)`，**浏览器标准禁止在 WS 握手阶段附加自定义 `Authorization` 请求头**。

因此 **Phase 1 必须拆分为 `Phase 1a` 与 `Phase 1b` 两阶段**，严禁把“前端零改动”和“强制 Token 鉴权”混在同一检查点：

- **Phase 1a（协议 100% 对等回归 —— 前端真零改动）**：
  - `lockbayd` 在 `--allow-dev-origin` 本地调试模式下允许开启显式 `--compat-no-auth`；
  - `GET /api/health` 继续返回 `app: "agent-harness"`（可附加可选字段 `product: "lockbay"`）；
  - 33 个 REST 端点 + 2 条 WS 通道字段与错误码 100% 保持原样，在不改动 `frontend/` 任何一行代码的前提下跑通全量 Vitest 与差分测试。
- **Phase 1b（启用控制面鉴权 —— 仅改 `frontend/src/services/` 与 `types/workspaces.ts`）**：
  - **Tauri 桌面端**：复用现有 `src-tauri/src/lib.rs` 的 `js_init_script` 能力，由薄壳读取 `~/.lockbay/daemon.token`（权限 `0600` / Win32 ACL）并注入仅驻留内存的上下文，**严禁落盘 `localStorage`**；
  - **`--web-only` 浏览器开发态**：由 [scripts/dev.py](../../scripts/dev.py) `--rust-backend` 在控制台打印一次性引导链接，或由 Vite 开发代理注入本地开发 Token；
  - **WebSocket 鉴权**：禁止把长效 `daemon.token` 明文拼入 WS URL Query（防日志与历史记录泄漏），改为先经受保护 HTTP 端点 `POST /api/auth/ws-ticket` 换取短时单次票据（或通过 `Sec-WebSocket-Protocol` 子协议承载）；
  - **Health 指纹演进**：先更新前端 `HealthResponseSchema` 放行 `app: "agent-harness" | "lockbay"`，再切换服务端返回 `"lockbay"`，并按 `API.md` 增量补充 `/api/agents/discover`、`/api/mcp/servers`、`/api/memory/*`、`/api/schedules/*`。

### 4.4 生命周期切换（Sidecar 随窗销毁 → `lockbayd` 常驻守护进程）

v1 中桌面关闭会触发 `--parent-pid` 看门狗强杀整个后端与子进程树；v2 `lockbayd` 需在后台持续运行 Cron 与远程 IM 审批，文档与实现须明确交接边界：

- **守护进程单实例与测试模式分离**：`lockbayd` 默认脱离 GUI 窗口独立常驻（通过 `~/.lockbay/daemon.lock` 单实例文件锁避免重复拉起）；仅在显式传入 `--ephemeral-parent-pid`（供自动化集成测试回收）时随父进程退出。
- **前端关窗守卫（`useCloseGuard` / `CloseConfirmModal`）演进**：关窗二次确认从单一「停止并退出」升级为清晰二选一：**「仅关闭桌面窗口（`lockbayd` 与活跃 Agent 继续后台运行）」** vs **「停止活跃任务并退出」**；无论选哪项，仍须保留未保存 CodeMirror 脏草稿拦截。
- **`src-tauri/` 薄壳定位不变**：窗口管理、系统托盘（唤起/退出常驻后台）、探活/拉起 `lockbayd` 与 Token 注入留在 `src-tauri/`，其余任何业务逻辑严禁进入桌面壳。

### 4.5 Phase 1 高风险重型子系统对齐清单

当前 33 个 REST + 2 条 WS 中，以下 5 个重型子系统是避免 `lockbayd` 替换 `backend/` 后功能退化的关键：

1. **跨平台 PTY 与行拦截**：Windows ConPTY（对齐现 `pywinpty` + `win_job.py` 行为）与 POSIX PTY 独立进程组创建与整树强杀、128KB 环形历史缓冲回放、`LineInputGuard` 行输入策略拦截。
2. **Worktree 环境嫁接与六重安全拆解**：`.harness`/`.lockbay/env-links/<id>.json` 清单管理、Windows 无提权 NTFS Directory Junction 创建、`teardown_pointers` 异常指针检测与「先拆指针再删目录」防误删主仓红线。
3. **受控文件乐观锁原子写**：`PUT /file` 全路径段敏感文件名脱敏（`.env*`/`.envrc`/`*.pem`/`*.key`）、symlink 逃逸阻断、UTF-8 / 大小写折叠校验、SHA-256 `expected_etag` 乐观锁与 Windows 瞬时文件锁退避重试。
4. **本机回环预览反向代理**：每会话独立临时端口转发 HTTP + HMR WebSocket、严禁非回环 SSRF、分端口 `Set-Cookie` + `Referrer-Policy: same-origin`、隔离 `auth_token` 与 `bridge_token`、HTML 桥接注入与 CSP 改写。
5. **按需本机 Edge/Chrome CDP 捕获**：本地浏览器探测、受 `Fetch` SSRF 守护控制的局部元素 PNG 截图与 Console/Network 日志采集，及无浏览器时的优雅降级。

---

## 五、六层工程验证与代码库形态体系（面向 AI Agent 的质量底座）

为确保在向 Rust 演进及后续迭代中，AI Agent「做正确的事最容易、做错的事无法编译或过不了门禁」，建立以下 6 层质量体系并直接映射到 Lockbay 各 crate 与流水线。

### 5.1 第一层：代码库形态（正确的事就是容易的事）

- **类型系统与精化类型（Make Illegal States Unrepresentable）**：
  - 在 `lockbay-core` 中禁用裸 `String` / `PathBuf` 贯穿领域接口，全面采用构造即校验的 Newtype 与代数枚举：
    - `SafeId`、`WorkspaceId`、`ConfinedRelPath`（构造阶段完成防 `..`、防 NTFS ADS、防 symlink 逃逸与敏感段判定）、`LoopbackUrl`、`EtagSha256`；
    - `RedactedSecret<T>`（自定义 `Debug`/`Display` 强制输出 `[REDACTED]`，从编译器层面阻断密钥进日志或错误消息）；
    - `TaskState` 代数状态枚举（仅 `Running { agent_id, worktree_id, attempt }` 持有运行期上下文，杜绝半成品脏状态）；
    - **Worktree 拆解 Typestate**：`VerifiedPointers` 凭证只能由只读指针校验函数签发，删除目录函数消费该凭证，**在编译期杜绝未拆 Windows Junction 就递归删除主仓目录**；
    - `MemoryRecord` 与 `Provenance` 强绑定，无来源标注无法进入 `ACTIVE` 检索索引。
- **深模块与清晰边界**：通过小公共面（`pub fn <= 5`）隐藏复杂度，把状态机、安全判定与并发锁封装在 `lockbay-core` / `lockbay-store` 内，避免浅层透传文件膨胀认知负担。
- **AST 级全仓代码修改器**：执行 `agent-harness` → `Lockbay` 重命名、`HARNESS_*` / `X-Harness-*` 替换或跨文件签名重构时，禁止盲目文本查找替换；统一使用 **`ast-grep`（`sg`）**（跨 Rust/TS/Python 语法树重写）或 `ts-morph`，对过渡期字段保留显式兼容适配器。
- **定时删除死代码与遗留 API**：防止 AI Agent 复制已废弃模式。Phase 1 双后端验收全绿后**立即整目录删除 `backend/`**；Phase 2 统一下线 `--compat-no-auth` 与旧兼容路由别名（如 `.../agents/{id}/diff`）。

### 5.2 第二层：静态分析（在任何代码运行之前就抓住问题）

- **编译期与 Lint 硬约束**：
  - Rust：`cargo fmt --check` + `cargo clippy --workspace --all-targets -- -D warnings`，并在根 `Cargo.toml` 开启 `[workspace.lints.clippy]`：`unwrap_used = "deny"`、`expect_used = "deny"`、`dbg_macro = "deny"`、`todo = "deny"`、`print_stdout = "deny"`（测试代码豁免）；
  - Frontend：`tsc -p tsconfig.app.json --noEmit` + `tsc -p tsconfig.test.json --noEmit`（`strict` + `noUncheckedIndexedAccess`）+ `biome check src tests`（禁止 `any`、认知复杂度 `<= 12`）。
- **架构与依赖边界检查**：
  - 用 Cargo Workspace 依赖图做编译期隔离 + `xtask` 解析 `cargo metadata --no-deps` 验证 `lockbay-core` 零重型 IO 框架依赖；
  - 引入 **`cargo-deny`**（`deny.toml` 管控禁用 crate、License、安全通告与版本冲突）；
  - 保留前端 `components -> hooks -> services -> types` 与 `services/` 唯一 HTTP/WS 出口规则。
- **死代码与未使用导出检测**：
  - Rust 启用 `#[deny(dead_code, unused_imports, unreachable_pub)]` + **`cargo-machete`** 清理 `Cargo.toml` 幽灵依赖；
  - Frontend 引入 **`knip`** 定期扫描孤儿组件、未用导出与冗余 npm 依赖。

### 5.3 第三层：测试体系（重集成/差分/契约/属性，少脆弱 Mock）

- **集成测试与端到端测试为主（少做脆弱单元测试）**：优先基于真实临时 SQLite WAL、真实 `git init` + `git worktree` + Windows Junction/POSIX Symlink、真实本机随机端口 `127.0.0.1:0` `lockbayd` 实例与 Playwright 实屏验证；纯单元测试集中于 `lockbay-core` 确定性状态转移与规则逻辑。
- **差分测试（Differential Testing）—— Phase 1 淘汰 Python 后端的核心武器**：
  - 编写后端实现无关的黑盒 HTTP + WS 场景语料（涵盖 33 端点、乐观锁 `409`、Worktree 合并/拆解、`PolicyProxy` 挂起与断连撤销、预览代理），同时驱动 **Python `backend/`** 与 **Rust `lockbayd`** 并逐字段对比状态码、`ErrorCode`、JSON 响应体与 WS 事件序列。
- **契约测试与快照 / 黄金测试**：
  - Rust 侧使用 `schemars` / `utoipa` 导出共享 DTO 的 JSON Schema，在 CI 中自动校验与 `frontend/src/types/*.ts` Zod Schema 的双向结构对齐；
  - Rust 侧使用 **`insta`** 锁定结构化契约快照（Wire JSON、Design Note Markdown、Policy 判定原因、`lockbay` CLI 输出）；前端保留 Playwright 双主题多视口黄金截图基线。
- **基于属性的测试（Property-Based）与模糊测试（Fuzzing）**：
  - 引入 **`proptest`**（进 PR CI）与 **`cargo-fuzz`**（进 Nightly），定向轰炸 4 个安全解析内核：
    1. `ConfinedRelPath` 路径沙箱与脱敏规则（符号链接环、Windows 保留名、NTFS ADS、混合分隔符、大小写折叠）；
    2. Shell 命令拆分与三级安全气闸（引号嵌套、管道、子 Shell、PowerShell `-EncodedCommand`、`~`/环境变量逃逸）；
    3. 预览反向代理 SSRF URL 校验证与 HTML/CSP 改写器；
    4. `GitMetadataVersion` 单调定序与 `ah.layoutPrefs` 迁移状态机。
- **基于模型的测试（Model-Based）**：使用 `proptest-state-machine` 对「多仓打开/聚焦/排空关闭」与「DAG 抢单 + 单父分支接力 + `retry`」生成随机合法/非法操作序列，逐步核对状态不变量（无悬空文件锁、无孤儿 Worktree、无跨仓状态泄露）。
- **定向变异测试（Mutation Testing）**：在 Nightly / 安全核 PR 中使用 **`cargo-mutants`** 仅针对安全与一致性内核（路径沙箱、策略引擎、Worktree 指针校验、ETag 乐观锁、成本熔断器）注入变异体，验证测试集是否真能捕获边界条件倒置。

### 5.4 第四层：形式化方法（按 ROI 精准取舍）

- **TLA+ 模型检验（精选 3 个高并发核心协议，Phase 1–2 落地）**：
  1. `WorkspaceRegistry` + `DrainGate` + 多仓焦点切换与并发卸载 + `GitMetadataVersion` 单调定序（证明无排空死锁、无旧响应回退新状态）；
  2. SQLite WAL DAG 原子抢单 + 多未合并父分支退让 + `Verify-on-Stop` / `auto_fix` 状态机（证明无双抢单、无终态回退）；
  3. `PolicyProxy` 长轮询审批挂起 + 客户端断连自动撤销 + 任务级免问缓存边界（证明无孤儿挂起、无跨任务越权复用）。
- **契约式设计（Design by Contract）**：在 `lockbay-core` 与 `lockbay-store` 模块边界使用前置/后置不变量检查与 Fail-Closed 硬断言（测试态辅以 `debug_assert!`，生产输入违例返回结构化 `HarnessError`/`LockbayError`）。
- **明确不做（克制边界）**：不引入 Lean / Coq 交互式定理证明；Phase 1–2 不为常规业务引入 Z3，仅当 Phase 3 `~/.lockbay/policy.toml` 规则组合膨胀出策略冲突分析需求时，再按需评估轻量 SMT 可达性检查。

### 5.5 第五层：运行时保障（仿真、回放、可观测与渐进发布）

- **运行时验证与 Fail-Closed 不变量**：密钥写日志/审计前强制脱敏；成本与死循环熔断器（Token / 轮次 / 连续错误阈值）触发即强停任务；未通过指针校验禁止清理隔离区；预览代理默认拒绝非回环目标。
- **确定性仿真测试（Deterministic Simulation Testing）**：依托 `lockbay-core` 零 IO 边界，将 **时钟（`Clock`）、随机数/ID（`Rng`/`IdGen`）、PTY 进程、LLM、MCP、IM 网关** 抽象为 Trait；在 `lockbay-runtime` 提供虚拟时钟 + 固定 Seed 仿真驱动，把 Cron 调度、超时强杀、审批断连、记忆防污染与成本熔断转化为毫秒级可 100% 复现的确定性测试。
- **录制与回放（Record & Replay）**：依托 `~/.lockbay/audit.db` 与脱敏事件轨迹，通过 `lockbay trace export / replay` 重放线上/本地故障会话并直接转为自动化回归用例。
- **结构化可观测性**：全链路使用 Rust `tracing` Span（统一绑定 `workspace_id`、`agent_id`、`task_id`、`request_id`）+ 自定义 `SecretRedactionLayer`，直接支撑 `lockbay trace` 与问题排查。
- **功能开关与本地化渐进发布**：通过 `~/.lockbay/config.toml`（及 Cargo feature）按功能灰度启用高风险能力（`rust_backend`、`mcp_gateway`、`memory_auto_extract`、`im_bridge`）；桌面安装包通过 **`nightly / beta / stable` 发布通道** + 启动自检 + `lockbay backup` 一键快照/回滚实现本地端金丝雀验证。

### 5.6 第六层：反馈循环（让 AI Agent 真正高频用得起来）

将现有 [scripts/verify.py](../../scripts/verify.py) 演进为 **`cargo xtask` 三级分层门禁**（Phase 0–1 过渡期由 `verify.py` 兼容编排，删 `backend/` 后由 `cargo xtask` 独立承载）：

| 门禁层级 | 目标耗时 | 触发时机 | 核心执行项 |
| :--- | :---: | :--- | :--- |
| **Tier 1：极速内循环** | `< 15s` | Agent 每次改完代码自检 | 增量 `cargo check` + 定向 `cargo nextest` + `biome check` + `tsc --noEmit` + 250 行/依赖边界扫描 |
| **Tier 2：Verify-on-Stop & PR 门禁** | `1–3 min` | 每次交付验收与 GitHub PR | `cargo fmt` + `clippy -D warnings` + `cargo-deny` + `cargo-machete` + `knip` + 全量集成/契约/差分/`proptest` + Vitest + Vite build + Markdown 链接巡检 |
| **Tier 3：深度离线门禁** | `10–30 min` | Nightly / Release / 安全核变更 | `cargo-mutants`（安全内核）+ `cargo-fuzz` + TLA+ TLC 模型校验 + 确定性长程仿真 + Playwright 双主题视觉回归 + 双平台构建 |

- **封闭可复现与沙箱隔离**：锁定 `rust-toolchain.toml`、`Cargo.lock`、`pnpm-lock.yaml`，CI 全程使用 `--locked` / `--frozen`；所有集成与仿真测试强制隔离于临时目录与 `127.0.0.1:0` 随机端口，零污染本机 `~/.lockbay/`、`~/.agent-harness/` 与默认 `18420` 端口。
- **结构化诊断与 Agent Eval 评估集**：`xtask` 失败输出紧凑定位信息（文件路径、行号、违规规则与最小修复建议）；针对核心 Agent 能力（气闸拦截准确率、记忆防污染召回、DAG 并发完成率、成本熔断响应）维护本地确定性 **Eval 套件**，作为每次规则与模型策略迭代的量化基准。

---

## 六、分阶段同步节奏与验收检查点（Phase 0 → Phase 4）

为避免「文档大幅超前于代码」或「双套实现长期漂移」，严格按以下检查点推进实施与合并：

- [ ] **Phase 0：契约归档、门禁重塑与底座就绪**
  - **前置输入**：取得已定稿的新版 Lockbay `BUSINESS.md` 与 `ARCHITECTURE.md` 正文。
  - 替换 [docs/specs/BUSINESS.md](../specs/BUSINESS.md) 与 [docs/specs/ARCHITECTURE.md](../specs/ARCHITECTURE.md)，同步更新 [AGENTS.md](../../AGENTS.md)、[docs/specs/CLEAN_CODE.md](../specs/CLEAN_CODE.md)、[docs/specs/SPEC.md](../specs/SPEC.md)、[docs/README.md](../README.md) 与 [docs/operations/OPERATIONS.md](../operations/OPERATIONS.md)（补 Rust MSRV 与 `dev.py --rust-backend`）。
  - 将本迁移方案提炼为 `docs/specs/DOC_MIGRATION_GUIDE.md` 归档入库。
  - 搭建 Cargo Workspace 四层骨架、`[workspace.lints.clippy]`、`deny.toml` 与 `cargo xtask` Tier 1/2 检查，改造 [test_architecture_fe_rust.py](../../backend/tests/test_architecture_fe_rust.py)（区分 `src-tauri/` 薄壳与 `crates/` 四层边界），并同步更新 [ci.yml](../../.github/workflows/ci.yml) Cargo 缓存。

- [ ] **Phase 1a：`lockbayd` 协议 100% 对等实现与差分验收（前端真零改动）**
  - 在 `crates/` 中完整交付 33 个 REST 端点、2 条 WS 通道与 5 个高风险重型子系统（ConPTY/POSIX PTY、Worktree 六重拆解、乐观锁原子写、预览反向代理、按需 CDP）。
  - 产出 `schemars` 契约校验、`proptest` 安全内核测试与 3 份核心并发 TLA+ 模型。
  - 在 `--allow-dev-origin --compat-no-auth` 模式下运行 **Python `backend/` vs Rust `lockbayd` 全量差分测试**，要求 100% 一致；前端 158 条 Vitest 与 Playwright 实屏冒烟在零修改 `frontend/` 下全绿。

- [ ] **Phase 1b & Phase 1 退出门禁：控制面鉴权切换、删 `backend/` 与文档收口**
  - 按 4.3 节切入控制面 Bearer Token、WS 短时票据与 `HealthResponseSchema` 双指纹兼容；按 4.4 节完成 `lockbayd` 常驻生命周期与前端 `useCloseGuard` 语义升级，以及旧数据/布局键值迁移。
  - 在 [docs/specs/API.md](../specs/API.md) 补齐控制面鉴权与跨域规范，沉淀并登记 `docs/specs/SECURITY.md`（同步加入 [ci.yml](../../.github/workflows/ci.yml) 链接检查清单）。
  - **硬退出条件**：黑盒集成/契约/差分测试 + Tier 2 门禁在 `lockbayd` 下全绿后，整目录删除 `backend/`（及解除 `verify.py` 对 `uv --project backend` 的依赖），并同步切换 [README.md](../../README.md)、[docs/operations/OPERATIONS.md](../operations/OPERATIONS.md) 与 [release.yml](../../.github/workflows/release.yml) 为纯 Rust `lockbayd` + `lockbay` 构建打包。

- [ ] **Phase 2–3：个人中枢能力扩展、遗留垫片清理与配置参考手册**
  - 使用 `ast-grep` 完成残余标识符收口；下线 `--compat-no-auth`、旧兼容路由别名与过渡期旧文档提示，运行 `cargo-machete` 与 `knip` 零死代码验收。
  - 在 [docs/specs/API.md](../specs/API.md) 增量补充 `/api/agents/discover`、`/api/mcp/servers`、`/api/memory/*`、`/api/schedules/*` 契约，在 `lockbay-runtime` 落地确定性仿真测试与 Eval 套件，并完善 `~/.lockbay/policy.toml`、`~/.lockbay/config.toml` 与 `agents.d/*.toml` 参考手册。

- [ ] **Phase 4：CLI 参考、远程 IM 接入、Tier 3 深度验证与发布**
  - 补齐 `lockbay` CLI（含 `lockbay backup`、`lockbay trace` 录制回放）与远程 IM 接入配置指南。
  - 跑通 Tier 3 门禁（安全内核 `cargo-mutants`、`cargo-fuzz`、TLA+ 全量校验、Playwright 视觉回归与 `nightly/beta/stable` 双平台安装打包）。
