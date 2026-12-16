<div align="center">

<img src="./docs/plans/agent-os-ui/lockbay_icon_light.svg" alt="Lockbay" width="76" height="76" />

# Lockbay

**Local Single-Entry Multi-Process Agent OS**

本地单入口、多进程、Local-First 的 Agent 工作台：同一个入口调度 Claude / Codex / Gemini CLI，
共享 Skills 与 `lockbayd` 托管的 MCP Hub，按需 Fork 独立进程树，用 Git Worktree 物理隔离，
任务结束后两阶段 GC 自动回收。

[![Rust](https://img.shields.io/badge/Rust-1.100.0-000000?logo=rust&logoColor=white)](#架构一览)
[![Tauri v2](https://img.shields.io/badge/Tauri-v2-24C8DB?logo=tauri&logoColor=white)](#架构一览)
[![React 19](https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=20232A)](#界面与能力)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9.3-3178C6?logo=typescript&logoColor=white)](#架构一览)
[![Local-First](https://img.shields.io/badge/Local--First-127.0.0.1-34D399)](#核心理念)
[![MCP Hub](https://img.shields.io/badge/MCP-Hub-8B5CF6)](#核心理念)
[![SQLite WAL](https://img.shields.io/badge/SQLite-WAL-003B57?logo=sqlite&logoColor=white)](#架构一览)

[Why Lockbay](#核心理念) · [界面与能力](#界面与能力) · [特性矩阵](#核心特性矩阵) · [架构](#架构一览) · [快捷键](#快捷键速查) · [快速开始](#快速开始) · [质量门禁](#质量门禁与打包) · [文档导航](#文档导航)

</div>

---

## 核心理念

**多进程，而不是多工种（Agent OS 范式）**。Lockbay 不再把固定槽位当作“多工种工位”，而是把每个任务建模为一个 Goal，
由主进程按需派生只承担单一能力边界的子进程：

| 原则 | 真实实现 |
| :--- | :--- |
| **统一入口** | 同一仓库可并行运行多个 Goal；一个 `lockbayd` 守护进程统一承接 REST / WS / 命令策略 / 审批。 |
| **共享能力，启动索引与按需披露** | 三层零破坏 Skills（`Builtin` → `~/.lockbay/skills.d/` → `<repo>/.lockbay/skills/`，项目 > 用户 > 内置；原始 UTF-8 整文件上限 32 KiB，含 front matter 或 TOML 包装；TOML 要求 `version=1` 与非空 `name / trigger_summary / body`）在 Goal 启动时通过 `LOCKBAY_SKILLS_INDEX` 注入含 `version` 与 `skills`（条目含 `scope`）的轻量 JSON 索引，按需 `lockbay kernel skill read <id>` 渐进式披露（HTTP 侧按请求重新加载）；`lockbayd` 通过 `McpHub` 托管 `~/.lockbay/mcp.d/<id>.toml` 定义的 stdio MCP 服务，按调用复用热连接并支持只读范围限制。 |
| **自主调度进程树** | 常驻 `Root` 通过 `lockbay kernel` 派生 `Worker`（可写 Worktree）、`Probe`（只读探索）与 `Reviewer`（Fresh 上下文只读复核）子进程：派生子进程使用 `fork / probe / review`，其余 `await / reply / merge / reap` 用于等待、答复、合并与回收。各角色能力掩码不同：`Root` 含 `fork / probe / review / await / reply / merge / reap`，`Worker` 与 `Probe` 可 `ask_parent`（`ask`），只有 `Reviewer` 可提交 `verdict`，同时可读取 Skills 并调用 `MCP_RO` 允许的工具。每个进程持有独立短生命期 `LOCKBAY_PROC_TOKEN` 与能力掩码，支持单进程 `pause / resume`（更新进程状态与预算计时，不挂起 OS 进程）、`message` 与 `cancel`；手动终端为交互 PTY，Agent OS 进程输出经管道订阅同一 WS 路由。 |
| **物理隔离** | `Root` 默认运行在 `.lockbay/worktrees/<proc_id>` 独立 Git Worktree，也可显式选择共享目录；`Worker` 始终独立建树；仅 `Full Access` 强制绑定 Worktree。`Probe` / `Reviewer` 在仓库根目录受只读能力掩码约束运行。仅成功退出的 `Worker` 会尝试冻结 `snapshot_commit`，由 `Root` 经合并仲裁按需顺序合入主仓，冲突安全回退。 |
| **两阶段 GC** | 阶段一（退出清理）：进程退出时记录退出摘要、撤销令牌并回收进程树；结构化 Transcript 与已上报用量分别入库，进程日志和只读回看仅保留在有界内存缓存中。阶段二（Worktree 回收）：终态 Goal、非 Worker 进程立即清理 Worktree，未合入 / 失败的 Worker 保留至 Goal 终态或 24h TTL。周期 GC 默认每 60 秒依据进程及 Goal 状态清理工作树和终态运行目录（TTL 默认 24h，可由 `LOCKBAY_GC_TICK_MS` / `LOCKBAY_WORKTREE_TTL_MS` 覆盖）；进程退出、回收或启动扫盘发现孤儿进程时，取消相应未答问题；启动扫盘将库内无存活句柄的非终态进程标记为终态并回收孤儿 Worktree，不按旧 PID 终止遗留 OS 进程。 |
| **双轨可见性** | Claude / Codex / Gemini 的 JSON 事件流被解析为结构化 Transcript（`text / thinking / tool_call / tool_result / diff / status / verdict / handoff`），同时保留原始输出。手动终端是交互 PTY；Agent OS 进程经 `Stdio::piped()` 管道输出并订阅同一 `/ws/terminal/{ws_id}/{agent_id}` 路由，stdout 按行处理且单行限 2 MiB、stderr 排空，终端 WS 的 input 帧只在存在手动运行句柄时接受输入（进程 `message` 仍可通过独立接口送入 stdin）。手动回看仅保留内存中末尾 131072 个 Unicode 字符并去 ANSI，进程日志缓存消失时返回空内容，退出摘要从数据库读取。Chat / CLI / Split 切换零断连。 |
| **权限硬底线** | 四档权限 `Ask / Accept Edits / Auto / Full Access`；即便在 `Full Access` 下，毁灭性命令仍永久 `BLOCKED`（仅对进入策略判定的命令生效——命令策略不是 OS 沙箱，仅适用于可信工作区），且 `Full Access` 仅允许在隔离 Worktree 内开启。 |

---

## 界面与能力

Lockbay 前端是严格薄客户端（React 19 + TypeScript + xterm.js + CodeMirror 6 + Zod），
只消费后端冻结的 HTTP / WS 契约；视觉语言为 **Warm Obsidian Dark** 与 **Warm Paper Light** 双主题。

### 主工作台定稿画板

| 浅色主画板（Warm Paper Light） | 暗色主画板（Warm Obsidian Dark） |
| :---: | :---: |
| ![浅色主画板](./docs/plans/agent-os-ui/v2_06_chat_page_light.png) | ![暗色主画板](./docs/plans/agent-os-ui/v2_06_chat_page_dualmode.png) |

| 四态交互与全收缩规范 | 组件原语与 Token 总表 |
| :---: | :---: |
| ![四态交互](./docs/plans/agent-os-ui/v2_07_chat_states_dualmode.png) | ![组件总表](./docs/plans/agent-os-ui/v2_05_component_system.png) |

### 二级核心页定稿画板

| 设置页（暗色 / 浅色） | 二级核心页总览 |
| :---: | :---: |
| ![设置页暗色](./docs/plans/agent-os-ui/v2_08_settings_page_dark.png) | ![二级页总览](./docs/plans/agent-os-ui/v2_09_secondary_pages_overview.png) |
| ![设置页浅色](./docs/plans/agent-os-ui/v2_08_settings_page_light.png) | [交互原型 secondary_pages_prototype.html](./docs/plans/agent-os-ui/secondary_pages_prototype.html) |

品牌矢量图标：[lockbay_icon_dark.svg](./docs/plans/agent-os-ui/lockbay_icon_dark.svg) · [lockbay_icon_light.svg](./docs/plans/agent-os-ui/lockbay_icon_light.svg)

### 主工作台（Chat / CLI / Split）

| 能力 | 实现与契约 |
| :--- | :--- |
| **三态主舞台** | `对话 (Chat)` / `终端 (CLI)` / `分屏 (Split)` 三态切换；终端宿主稳定挂载，切换模式与工作区不重建 xterm、不重连 WS。 |
| **结构化 Transcript** | REST `GET /api/workspaces/{ws_id}/goals/{goal_id}/transcript?after_seq=0&limit=200`（参数可省略，默认 `0` 与 `200`）与 WS `/ws/transcript/{ws_id}/{goal_id}` 增量推送、游标补发。 |
| **真 PTY / WS 零断连** | 手动终端（交互 PTY）与 Agent OS 进程（管道输出订阅）共用 `/ws/terminal/{ws_id}/{agent_id}`；全局事件走 `/ws/events`；握手校验受信 Origin 与 30 秒单次 WS 票据（`POST /api/auth/ws-ticket`），`parent_pid` 为可选参数，提供时才比对。 |
| **进程树与审批停靠区** | 输入框上方「任务 / 进程树」胶囊展开 Root / Worker / Probe / Reviewer 实时状态与单进程微干预；审批条分两路：`state.approvals` 承接手动 / 调度槽位的命令审批（`/api/policy/check` + `LOCKBAY_AGENT_ID`，不保证每个 Root 或子进程命令都进入审批条），`processTree.asks` 承接 Agent OS 进程提问（`ask_parent` / `reply`）。 |
| **右侧检视器** | 按需滑出的 Diff、运行日志、CodeMirror 6 乐观锁代码编辑、本机回环预览代理（Design Mode 批注 + 按需 CDP 截图）与只读回看抽屉。 |
| **命令面板与外观** | `Ctrl+K` 命令面板聚合 Goal、工作区、共享 Skills 与全部二级页导航；深色 / 浅色 / 跟随系统三态主题。 |

### 二级核心页（Settings / Skills & MCP / Usage & Budgets / Worktrees & Audit）

| 页面 | 前端入口与能力 | 主要后端契约 |
| :--- | :--- | :--- |
| **Settings** | 通用与外观、Agent 预设与默认模型（仅预填新 Goal）、安全策略与权限基线（命令风险试算）、快捷键、守护进程与诊断。 | `GET/PATCH /api/settings/defaults`、`POST /api/policy/simulate`、`GET /api/diagnostics` |
| **Skills & MCP** | 按 `Builtin / 用户 / 项目` 过滤与搜索共享 Skills 索引，按需展开正文；查看 `McpHub` 连接池快照与工具列表，显式点击才探测服务器。 | `GET /api/workspaces/{ws_id}/skills`、`GET .../skills/{skill_id}`、`GET /api/mcp/hub/servers`、`GET .../{id}/tools`、`POST .../{id}/probe` |
| **用量与预算** | 两个独立账本：Agent OS Goals 多进程账本与手动 PTY Task 网关账本；分币种实报费用、缺报统计、分页与按 Goal / Provider 模型汇总。 | `GET /api/workspaces/{ws_id}/usage/summary` |
| **Worktrees & Audit** | 当前工作区只读工作树台账（归属、分支、保留原因、预计到期、只读 Diff 抽屉）与本机全局 7 天安全审计时间线（无工作区也可查看）。 | `GET /api/workspaces/{ws_id}/worktrees`、`GET .../worktrees/{id}/diff`、`GET /api/audit/events` |

---

## 核心特性矩阵

| 领域 | 特性 |
| :--- | :--- |
| **多 Agent 进程** | Claude / Codex / Gemini CLI 预设发现与模型 / 推理强度元数据；`Goal` 并行；`Root` 保活、上下文阈值 / 崩溃交接；`Worker / Probe / Reviewer` 派生与能力掩码；`ask / reply` 双向 IPC；单进程暂停或恢复进程状态与预算计时、纠偏消息、取消。 |
| **隔离与合并** | `Root` 默认 Worktree（可选共享目录，仅 `Full Access` 强制 Worktree）、`Worker` 独立建树、`Probe / Reviewer` 在仓库根目录受只读能力掩码约束；仅成功 `Worker` 退出时尝试冻结 `snapshot_commit` 并由 `Root` 顺序合并仲裁；工作树 TTL 与定期 / 启动期 GC 清扫；`.lockbay/env-links` 环境嫁接与安全拆解。 |
| **共享能力** | 三层 Skills 渐进式披露（`lockbay.kernel` / `lockbay.verify` / `lockbay.diff` 内置）；`McpHub` 托管 stdio 连接池、只读工具白名单、空闲 / 调用超时；`config.toml` 声明项仅作 `DECLARED` 登记。 |
| **安全与审计** | 控制面 Bearer Token（`daemon.token` 0600 / Windows 当前用户 ACL）与单次 WS 票据；命令策略（`Allow / RequiresApproval / Blocked`）；审批断连撤销与单任务记忆；`audit.db` 7 天滚动审计与 500ms `busy_timeout`；子进程环境白名单与秘密脱敏。 |
| **计量与预算** | Goal 总预算树到子进程切片的级联熔断；Token 与多币种费用整数账本；手动 PTY Task 网关租约、心跳与幂等结算。 |
| **工作台编辑与预览** | CodeMirror 6 多标签编辑与 SHA-256 乐观锁冲突提示；本机回环预览反向代理；Design Mode 选择、批注落盘 `.lockbay/design-notes/`；按需本机 Edge/Chrome CDP 截图落盘 `.lockbay/design-captures/`。 |
| **个人中枢** | 默认关闭的本地记忆库（`memory.db`）；UTC `discover` 计划预览（不后台执行）；MCP 声明登记；脱敏诊断与私密崩溃日志。 |

---

## 架构一览

**前后端严格分离、低耦合高内聚**。根目录作为 Cargo Workspace 管理五个纯 Rust crate 与 `xtask`，`src-tauri/` 是独立锁文件的 Tauri v2 薄壳；基本开发流程中的 Python 仅用于开发启动器与质量门禁脚本（标准库，无业务后端），此外备份恢复与可选受信凭据 / 网关 / 启动器运维脚本同样使用 Python 标准库。

```mermaid
flowchart TB
  subgraph Shell["桌面与前端（薄客户端）"]
    Tauri["src-tauri (Tauri v2 薄壳：拉起/探活 lockbayd、注入令牌)"]
    FE["frontend (React 19 · TypeScript · xterm.js · CodeMirror 6 · Zod)"]
  end

  subgraph WS["Rust Cargo Workspace (crates/* + xtask)"]
    CLI["lockbay-cli (lockbay：health / workspaces / discover / goal / kernel)"]
    Daemon["lockbay-daemon (lockbayd：127.0.0.1:18420 REST / WS · 鉴权 · 事件广播)"]
    Runtime["lockbay-runtime (AgentOsKernel · PTY · Worktrees · Skills · McpHub · Preview · Tasks)"]
    Store["lockbay-store (SQLite：blackboard / memory.db WAL · audit.db 回滚日志 · registry)"]
    Core["lockbay-core (#![no_std] 纯领域类型 / 状态机 / 策略核)"]
    Xtask["xtask (arch · budgets · contracts · shell · tier1 / tier2 · stage-binaries)"]

    Daemon --> Runtime
    Daemon --> Core
    Runtime --> Store
    Store --> Core
    Runtime --> Core
    CLI --> Core
  end

  FE -->|"HTTP REST + WS（Bearer Token + 单次票据）"| Daemon
  Tauri -->|"bootstrap / 健康探查"| Daemon
  CLI -->|"HTTP（Bearer Token）"| Daemon
```

| 层级 / 目录 | 职责与约束 |
| :--- | :--- |
| **`crates/lockbay-core`** | 纯领域与策略核：`Goal / Process / Transcript / ReviewVerdict` 类型与状态转移、`PermissionMode`、`CapMask`、命令风险分类、路径与秘密校验；`#![no_std]` 且依赖仅允许白名单。 |
| **`crates/lockbay-store`** | 持久化与审计：SQLite STRICT 表，`blackboard` 任务与 Agent OS 记录及 `memory.db` 默认启用 WAL，`audit.db` 默认回滚日志并配置 500ms `busy_timeout`；另含注册表与用量账本。 |
| **`crates/lockbay-runtime`** | 运行时内核：`AgentOsKernel`（进程树、Transcript 解析、IPC、预算树、合并仲裁、GC）、手动 PTY 与调度器、Worktree、Skills、`McpHub`、预览代理与 CDP、个人中枢。 |
| **`crates/lockbay-daemon`** | HTTP / WS 接入与鉴权：Axum 路由、Bearer / WS 票据、Origin / Host 校验、`no-store` 策略、事件广播与受管网关。 |
| **`crates/lockbay-cli`** | `lockbay` CLI：控制面查询、`goal` 子命令，以及供派生进程调用的 `kernel` 子命令（仅用 `LOCKBAY_PROC_TOKEN`）。 |
| **`xtask/`** | 仓库门禁：依赖分层（`core → store → runtime → daemon / cli`）、文件 / 参数 / 公开方法体量、契约与 `src-tauri/` 薄壳白名单、`tier1` / `tier2` 与二进制暂存。 |
| **`src-tauri/`** | 桌面薄壳：窗口、图标与 `lockbayd` / `lockbay` 外部二进制打包（`binaries/`）；禁止业务逻辑。 |
| **`frontend/`** | 薄客户端：`src/components/` 主工作台与二级页、`src/hooks/` 会话与布局状态、`src/services/` REST / WS 传输、`src/types/` Zod 严格契约；`index.css` / `settings.css` / `secondary.css` 双主题 Token。 |
| **`scripts/`** | 开发启动器（`dev.py`）、一键门禁（`verify.py`）、前端预算与契约检查、备份恢复与 Windows 受信网关 / 启动器脚本。 |

数据目录默认为 `~/.lockbay/`（Windows `%USERPROFILE%\.lockbay\`），包含 `daemon.token`、`daemon.lock`、
`config.toml`、`policy.toml`、`agents.d/*.toml`、`skills.d/`、`mcp.d/`、`memory.db`（WAL）与
`audit.db`（默认回滚日志，500ms `busy_timeout`）；工作区任务与 Agent OS 数据库默认位于
`<repo>/.harness/blackboard.db`（仅在已有唯一的 `<repo>/.lockbay/blackboard.db` 时沿用后者，两者并存视为冲突），
工作区锁始终为 `<repo>/.harness/workspace.lock`；其余运行目录（Worktrees、`env-links`、项目技能、设计批注 / 截图等）
位于 `<repo>/.lockbay/`。详见[配置手册](./docs/operations/CONFIGURATION.md)。

---

## 快捷键速查

| 分组 | 快捷键 | 行为 |
| :--- | :--- | :--- |
| **全局导航** | `Ctrl+K` | 打开命令面板 |
| | `Ctrl+,` | 打开 / 关闭设置 |
| | `Ctrl+B` | 收起 / 展开左侧栏（编辑区与终端内除外） |
| | `Ctrl+]` / `Ctrl+J` | 收起 / 展开右侧检视器 |
| | `Esc` | 关闭最上层弹层、退出输入或从二级页返回工作台 |
| | `Ctrl+Shift+L` | 循环切换深浅外观 |
| **主舞台与审批** | `Alt+1` / `Alt+2` / `Alt+3` | 切换 Chat / CLI / Split |
| | `Alt+A` | 返回工作台并聚焦待审批或子进程提问 |
| **主舞台与编辑** | <kbd>Ctrl+&#96;</kbd> | 切换终端画布 |
| | `Ctrl+Shift+W` | 关闭当前代码标签 |
| | `Ctrl+Shift+F` | 切换面板最大化 |
| | `F2` | 重命名侧栏槽位（仅侧栏非编辑区） |
| **终端按键** | `Ctrl+C` | 有选区时复制，无选区时传递给终端 |
| | `Esc` / `Ctrl+D` / `Ctrl+Z` / `Ctrl+R` | 直接传递给终端 |

---

## 快速开始

### 环境要求

- Rust `1.100.0`（工具链与 `clippy` / `rustfmt` 组件由 [rust-toolchain.toml](./rust-toolchain.toml) 锁定）
- Node.js `22.12+` 与 `pnpm 12.6.0`
- Git（用于 Worktree 隔离、差异与合并）
- Python `3.12+`（标准库；基本开发流程仅执行 `scripts/dev.py` 与 `scripts/verify.py`，备份恢复与可选受信凭据 / 网关 / 启动器运维脚本另见下文）

### 安装与开发运行

```bash
pnpm --dir frontend install --frozen-lockfile

# Tauri 桌面开发模式（自动编译并拉起纯 Rust lockbayd）
python scripts/dev.py

# 纯浏览器调试模式（5173 端口；自动注入开发态 Bearer Token，令牌仅驻内存）
python scripts/dev.py --web-only
```

`lockbayd` 默认监听 `127.0.0.1:18420`，启用控制面 Bearer Token（`daemon.token`）与单实例锁 `daemon.lock`。
Windows ConPTY 与 Linux POSIX PTY 均受支持；`shell` 预设提交前在本地重建输入行编辑。命令策略不是操作系统沙箱，
仅在可信工作区启动自定义命令或 CLI，该前提同样适用于 Agent OS 进程树。

### 本地构建与打包

```bash
# 生产构建：先编译并暂存原生 lockbayd / lockbay，再执行 Tauri 打包
cargo xtask stage-binaries --release
./frontend/node_modules/.bin/tauri build          # POSIX
.\frontend\node_modules\.bin\tauri.cmd build      # Windows PowerShell
```

### `lockbay` CLI

服务启动后自动读取 `~/.lockbay/daemon.token`（或 `LOCKBAY_TOKEN`）：

```bash
cargo run --locked --bin lockbay -- health
cargo run --locked --bin lockbay -- workspaces
cargo run --locked --bin lockbay -- discover

# Goal 与进程内核控制面
cargo run --locked --bin lockbay -- goal --help
cargo run --locked --bin lockbay -- goal create --workspace <ws_id> --title "<标题>" --prompt "<任务>"
cargo run --locked --bin lockbay -- kernel --help
```

- `lockbay goal`：`create / list / message / cancel`。
- `lockbay kernel`：`skill read <id>`、`mcp list / call`、`reap`、`fork`、`probe`、`await`、`ask`、`reply`、`review`、`verdict`、`merge`；由派生进程使用 `LOCKBAY_PROC_TOKEN` 与 `LOCKBAY_PROCESS_ID` 调用，不暴露桌面 `daemon.token`。

### 外部 Hook 接入

手动或调度槽位启动进程时会注入 `LOCKBAY_API_URL`（兼容 `HARNESS_API_URL`，默认 `http://127.0.0.1:18420`）、
`LOCKBAY_WORKSPACE_ID`、`LOCKBAY_AGENT_ID`（兼容 `HARNESS_*`）及可选任务变量；Agent OS 进程树则由内核注入
`LOCKBAY_PROCESS_ID`、`LOCKBAY_GOAL_ID`、`LOCKBAY_SKILLS_INDEX` 与 `LOCKBAY_PROC_TOKEN`，进程提问走 `ask_parent` / `reply`
并在 `processTree.asks` 中展示。下文 `/api/policy/check` Hook 仅适用于已存在对应手动 / 调度槽位的进程，`agent_id`
必须为实际槽位 ID（未知槽位会被拒绝，默认值不会回退到 `agent-1`）。外部 Hook 需携带控制面 Bearer Token 与
`X-Lockbay-Client: cli-hook`（兼容 `X-Harness-Client`）：

```bash
TOKEN="${LOCKBAY_TOKEN:-$(cat "${LOCKBAY_DATA_DIR:-$HOME/.lockbay}/daemon.token")}"
curl -sS -X POST "${LOCKBAY_API_URL:-http://127.0.0.1:18420}/api/policy/check" \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer ${TOKEN}" \
  -H "X-Lockbay-Client: cli-hook" \
  -d '{"workspace_id":"'"${LOCKBAY_WORKSPACE_ID:-}"'","agent_id":"'"${LOCKBAY_AGENT_ID:-}"'","task_id":null,"command":"git push origin HEAD","cwd":"'"$(pwd)"'"}'
```

---

## 质量门禁与打包

```bash
# 格式化、架构 / 体量 / 契约 / 迁移规则、clippy、测试与未用依赖检查
cargo fmt --all --check
cargo xtask arch
cargo clippy --locked --workspace --all-targets -- -D warnings
cargo test --locked --workspace
python scripts/verify.py
pnpm --dir frontend run check:unused

# 聚合门禁
cargo xtask tier1      # arch + cargo check + core 测试 + biome + tsc + TS 预算
cargo xtask tier2      # 调用 scripts/verify.py
```

- `scripts/verify.py` 为仓库默认验收入口：先做源码物理体量静态扫描，再执行 `cargo xtask rust-checks`、前端 `tsc` / `biome` / `vitest` / TS 预算 / `vite build`，以及 `src-tauri/` 的 `fmt` / `check` / `clippy`。
- `cargo xtask rust-checks` 会运行 `cargo-machete`；首次使用可执行 `cargo install cargo-machete --version 0.10.1 --locked`。
- `cargo xtask` 另提供 `tools`（检查 `cargo-machete` / `ast-grep` / `knip` 等工具）与 `stage-binaries [--release]`。
- 离线环境可设置 `CARGO_NET_OFFLINE=true`、`UV_OFFLINE=1`、`PNPM_CONFIG_OFFLINE=true` 后执行上述命令。

---

## 文档导航

完整文档索引与历史规划状态见 [docs/README.md](./docs/README.md)。

| 文档 | 内容 |
| :--- | :--- |
| [AGENT_OS_ARCHITECTURE_PLAN.md](./docs/plans/AGENT_OS_ARCHITECTURE_PLAN.md) | Lockbay Agent OS 架构定稿与原始 Phase 1–3 实施路线（交付现状见根 README，Phase 4 二级页规范见 [SECONDARY_PAGES_UI_SPEC.md](./docs/plans/agent-os-ui/SECONDARY_PAGES_UI_SPEC.md)） |
| [CHAT_DUALMODE_UI_SPEC.md](./docs/plans/agent-os-ui/CHAT_DUALMODE_UI_SPEC.md) | 主工作台 Chat / CLI 双模式与视觉基线规范 |
| [SECONDARY_PAGES_UI_SPEC.md](./docs/plans/agent-os-ui/SECONDARY_PAGES_UI_SPEC.md) | 设置页与二级核心页视觉、交互及契约规范 |
| [ORCA_UI_REFERENCE_DIGEST.md](./docs/plans/agent-os-ui/ORCA_UI_REFERENCE_DIGEST.md) | UI 空间比例与组件原语参考摘要（零第三方代码 / 运行时耦合） |
| [LOCKBAY_MIGRATION_PLAN.md](./docs/plans/LOCKBAY_MIGRATION_PLAN.md) | 从旧版 FastAPI 原型迁移到纯 Rust `lockbayd` 的历史规划与阶段检查点 |
| [ADE_UPGRADE_PLAN.md](./docs/plans/ADE_UPGRADE_PLAN.md) | 多仓常驻 ADE、编辑器与预览代理的历史演进规划 |
| [FRONTEND_UX_POLISH_PLAN.md](./docs/plans/FRONTEND_UX_POLISH_PLAN.md) | 自由工作台、拖拽分屏与视觉体感升级记录 |
| [API.md](./docs/specs/API.md) | 个人中枢 REST 增量契约、终端 / 回看与用量网关契约 |
| [CONFIGURATION.md](./docs/operations/CONFIGURATION.md) | 本地配置、TOML v1、Skills / MCP、鉴权、备份恢复与排障手册 |
| [models/CONTRACTS.md](./models/CONTRACTS.md) | 形式化模型（WorkspaceRegistry / TaskDag / PolicyProxy）与可执行契约映射 |
| [tests/loopback/HISTORY_BEHAVIOR.md](./tests/loopback/HISTORY_BEHAVIOR.md) | 历史协议行为回放、双轨可见语义与因果独立验收说明 |

### 运维与专项验证

- **双库备份与跨目录中断恢复**：`scripts/lockbay_backup.py` 与 `scripts/lockbay_restore.py` 支持 `hot` / `cold` / `restore` / `recover`（适配 `python -I -B`）；`audit.db` 默认回滚日志并配置 500ms `busy_timeout`，在锁及时释放时可在不停服热备中不丢审计事件，若遇持续写锁或存储故障则快速失败且不补记；详见[配置手册](./docs/operations/CONFIGURATION.md)。
- **Windows 受管网关与启动器恢复**：`scripts/lockbay_credentials.py`、`scripts/lockbay_gateway.py` 与 `scripts/lockbay_launcher.py` 提供凭据隔离、状态库完整性阻断与轮换崩溃对账恢复。
- **双轨验收**：历史快照 `lockbay-370e/raw1.jsonl` 的严格 / 行为差分保留退出 `1` 原结论；现行可见语义、因果时序与对称补采验收见 `python -B tests/loopback/current_visible_semantics.py`，详见[API 文档](./docs/specs/API.md)与 [HISTORY_BEHAVIOR.md](./tests/loopback/HISTORY_BEHAVIOR.md)。
- **零云费用 Eval 与模型检查**：依赖缓存后运行 `cargo test --locked --offline -p lockbay-runtime --test personal_eval -- --nocapture`；TLA+ 模型运行方式见 [models/README.md](./models/README.md)。
