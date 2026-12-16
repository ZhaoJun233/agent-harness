# AGENT_OS_ARCHITECTURE_PLAN.md — Lockbay Agent OS 架构定稿与 Backend-First 实施计划

> **状态**：✅ 架构与前端视觉基线已终审定稿（经 6 轮深度 Grill-Me 决策一次定音）；**当前已落地：Agent OS Phase 1–4 已交付并验证（HEAD `cd42b1c6`），本文保留原始定稿设计，实施现状见根 [README.md](../../README.md)**
> **审计基线**：`E:/item/myAgent`（`HEAD = b6dccd9981bbdaeadadc73caf2c53cd61cc2e0b3`，纯 Rust `lockbay-{core,store,runtime,daemon,cli}` + Tauri v2 薄壳 + React 19 / TypeScript 前端；参见 [API.md](../specs/API.md)、[CONFIGURATION.md](../operations/CONFIGURATION.md)）  
> **配套前端设计定稿**：[CHAT_DUALMODE_UI_SPEC.md](./agent-os-ui/CHAT_DUALMODE_UI_SPEC.md) · [ORCA_UI_REFERENCE_DIGEST.md](./agent-os-ui/ORCA_UI_REFERENCE_DIGEST.md) · 视觉稿 [浅色主画板](./agent-os-ui/v2_06_chat_page_light.png) / [暗色主画板](./agent-os-ui/v2_06_chat_page_dualmode.png) / [四态规范](./agent-os-ui/v2_07_chat_states_dualmode.png) / [组件总表](./agent-os-ui/v2_05_component_system.png) · 品牌图标 [暗色 SVG](./agent-os-ui/lockbay_icon_dark.svg) / [浅色 SVG](./agent-os-ui/lockbay_icon_light.svg)  
> **核心理念**：**「多进程，而不是多工种（Agent OS 范式）」** · 前后端严格分离（低耦合、高内聚） · **Backend-First 优先推进后端内核**  
> **不变红线**：零外部社区耦合；`lockbay-core` 保持 `#![no_std]` + `PURE_DEPS` 白名单（`xtask/src/architecture.rs:13`）；严格四层依赖 `core -> store -> runtime -> daemon/cli`；`src-tauri/` 保持薄壳白名单；`~/.lockbay/config.toml` v1 严格向后兼容；每生产文件 ≤ 250 行、每函数 ≤ 5 参数、每模块/impl 公开函数 ≤ 5；全量通过 `cargo xtask arch` 与 `uv run --project backend python scripts/verify.py`。

---

## 0. 已锁定的 6 项 Grill-Me 终审决策矩阵

| 编号 | 决策主题 | 终审定音结论 |
| :---: | :--- | :--- |
| **G1** | **Chat 原生结构化流 + 原始 PTY 双轨** | **一步到位纳入后端 Phase 1–2**：内核原生解析 Claude / Codex / Gemini CLI 的 JSON 事件流（`text / thinking / tool_call / tool_result / diff / status`），持久化至 SQLite STRICT 表 `process_transcript_events`，经 `/ws/transcript/{ws_id}/{goal_id}` 增量推送与游标补发；同时 100% 保留原始 PTY 与 `/ws/terminal/{ws_id}/{proc_id}` 支撑「对话 \| 终端 \| 分屏」零断连切换。 |
| **G2** | **Root 主进程生存形态与健康守护** | **常驻保活会话 + 内核健康守护**：同一 Goal 内 `Root` 常驻保活支持多轮续聊；内核持续监测上下文占比/轮次阈值与异常退出，触发阈值或崩溃时自动生成结构化交接快照（`goal_handoffs`）并无缝拉起接力 `Root`（`generation + 1`），前端对话流连续无断层。 |
| **G3** | **4 类能力边界进程谱系 + 双向 IPC + 单进程微干预** | `ProcessKind = Root \| Worker \| Probe \| Reviewer`（零虚拟人设）：新增免 Worktree、秒启秒毁的轻量只读探索进程 `Probe`；子进程遇歧义可通过 `lockbay kernel ask` 进入 `WaitingInput`（暂停预算时钟）向 `Root`（必要时升级至用户）发问；用户可对任意派生进程单独 `pause / resume / message` 或直连 PTY 接管，无需 Cancel 整棵树。 |
| **G4** | **统一入口边界：单仓多 Goal 并行 + 只读参考目录** | 同一仓库允许并行运行多个活跃 `Goal`（独立 Worktree 互不踩踏，共享 `Terminals.worktrees` 串行 Git 锁保护合入）；每 Goal 绑定 **1 个主仓库**，支持声明 `reference_dirs: Vec<CanonicalReadOnlyPath>`（经 `cap-std` / 沙箱硬校验禁止写回，满足跨仓查考零写冲突）。 |
| **G5** | **共享 Skills 渐进式披露 + `lockbayd` 托管共享 `McpHub`** | 三层零破坏发现（Builtin + `~/.lockbay/skills.d` + `<repo>/.lockbay/skills/`）+ **渐进式披露**：启动仅注入轻量索引（`id / name / trigger_summary`），按需 `lockbay kernel skill read <id>` 拉取正文；`lockbayd` 统一托管 `config.toml` 中启用的共享 MCP Server 生命周期与连接池（`McpHub`），经受控控制面按最小权限掩码复用，零冷启动重复且保持 `child_env` 零凭据泄露。 |
| **G6** | **4 项核心后端内核机制锁死** | ① **控制面**：本地受控 `lockbay kernel <subcommand>` CLI + 单进程短生命期 `LOCKBAY_PROC_TOKEN`（永不泄露 `daemon.token`）+ 纯 JSON stdout（外层后续可薄包 MCP）；② **合并仲裁**：子进程各自隔离 Worktree 冻结 `snapshot_commit`，由 `Root` 按需顺序调用 `lockbay kernel merge <proc_id>` 复用 `worktrees/merge.rs` 合入，冲突安全回退并回报；③ **两阶段 GC**：退出归档摘要与只读回看后立即销毁 OS 进程树/PTY/令牌，`Probe`/`Reviewer`/已合入 `Worker` 立即清资源，未合入/失败 `Worker` 留至 Goal 结束或 24h TTL（叠加 daemon 启动期孤儿扫盘）；④ **盾牌 `FullAccess` 硬底线**：跳过常规 `REQUIRES_APPROVAL`，**永久保留 `BLOCKED` 毁灭命令硬阻断与路径沙箱**，默认仅允许在隔离 Worktree 内开启。 |

---

## 一、现有架构实态审计（绑定真实文件与行号）

### 1.1 静态槽位与“手动 vs 编排”互斥耦合点

Lockbay 底层通道已具备动态基础（`State.channels` 支持 128 个动态通道与空闲回收，`crates/lockbay-runtime/src/manual/hub.rs:33-51`；`State.runs` 为按 `SafeId` 索引的 `HashMap<String, Run>`，`manual/mod.rs:61-62`），但上层模型存在以下 7 处耦合瓶颈：

| 耦合点 | 真实文件与行号 | 现状瓶颈 |
| :--- | :--- | :--- |
| **固定 4 槽位硬编码** | `crates/lockbay-runtime/src/slots.rs:38-48`<br>`crates/lockbay-runtime/src/manual/schedule_config.rs:19, 31-35`<br>`frontend/src/hooks/useWorkbenchLayout.ts:5` | `Agents::default()` 硬编码 `agent-1..=4`；`ScheduleConfig` 限制 `agent_ids` 为 `1..=4`；前端 `SLOT_IDS` 绑定 4 个静态槽位。 |
| **手动会话与编排器互斥** | `crates/lockbay-runtime/src/manual/lifecycle.rs:81-84`<br>`crates/lockbay-runtime/src/manual/scheduler.rs:139-143` | `start()` 因 `orchestrator_running` 拒绝启动；`schedule()` 因 `!s.runs.is_empty()` 拒绝启动，阻断主 Agent 动态派生子进程。 |
| **手工任务卡驱动队列** | `crates/lockbay-store/src/blackboard.rs:8-28`<br>`crates/lockbay-daemon/src/tasks.rs:21, 51-84` | `TaskSpec` 依赖用户手工填表建卡与人工点击“启动编排器”抢单（`scheduler.rs:52-84`），而非由主 Agent 自主调度。 |
| **缺少进程树、结构化流与双向 IPC** | `crates/lockbay-runtime/src/manual/mod.rs:76-92`<br>`crates/lockbay-runtime/src/manual/launch.rs:19-41, 107-125` | `Run` 仅面向单槽位原始 PTY，无 `goal_id / parent_id / kind / generation / transcript` 模型，也无供主 Agent 调用内核的受控能力令牌。 |
| **策略门控缺权限档位与只读掩码** | `crates/lockbay-daemon/src/hook.rs:59-71`<br>`crates/lockbay-runtime/src/manual/hub.rs:88-130` | 当前仅有固定风险分级 + 任务级 `allow_task_similar`，缺 Goal/进程级 `permission_mode` 以及 `Probe`/`Reviewer` 强制只读边界。 |
| **个人中枢与 MCP 处于静态声明态** | `crates/lockbay-runtime/src/personal/config.rs:9-46, 102-166`<br>`crates/lockbay-runtime/src/personal/mod.rs:54-120` | `config.toml`（`v1` + `deny_unknown_fields`）仅声明 `mcp_servers` (`status: "DECLARED"`)，尚未托管进程池，也无共享 Skills 渐进式披露机制。 |
| **守护进程主路由已达 250 行上限** | `crates/lockbay-daemon/src/api.rs:1-250`（250/250 行） | 新 OS 路由必须拆分至独立文件（`goals.rs / processes.rs / skills.rs / kernel_rpc.rs / transcript.rs`），`api.rs` 仅做极薄 `.merge(...)` 挂载。 |

### 1.2 直接复用的既有硬化内核资产

以下经过离线门禁与多轮回环验证的模块直接作为 Agent OS 底座复用，**零重复造轮子**：

- **进程树隔离与防孤儿强杀**：`crates/lockbay-runtime/src/pty/{mod,windows,unix}.rs`（Windows ConPTY + Job Object `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` / `TerminateJobObject`；Unix PTY + `setpgid` + `kill(-pid, SIGKILL)`）、`git_exec.rs:45-140`（无 `unpark` 残留令牌双管道收割）、`registry/shutdown.rs:18-22`（原子停机级联）。
- **Worktree 隔离、防脏树合并与 TOCTOU 安全拆解**：`worktrees/{mod,merge,teardown,diff,graft,ownership}.rs`（`graft::detach_env`、`history::guard`、`--no-ff` 合入、`teardown.rs:63-90` inode 锚点 + `cap-std` nofollow 删除 + CAS `update-ref -d`）。
- **预算时钟、多币种用量账本与自动熔断**：`lockbay-store/src/usage.rs:10-90`（`meter_limits` / `meter_requests` STRICT 表 + 幂等回执）、`manual/budget.rs:8-111`（250ms 节拍 `ExecutionTime` 时钟 + 超限自动 `stop_run`）、`daemon/src/metering.rs`（`no-store` 防缓存）。
- **安全策略、凭据隔离与不可篡改审计**：`lockbay-core/src/{policy,policy_parse,policy_shell,terminal_policy}.rs`（`#![no_std]` 纯函数分类）、`child_env.rs:4-67`（严格白名单剥离 `LOCKBAY_TOKEN` 与 Provider 密钥）、`lockbay-store/src/audit.rs:5-90`（7 天滚动 `WITHOUT ROWID` + `secure_delete=ON`）。
- **只读回看与契约门禁**：`manual/review.rs`（`no-store` 只读截断快照）、`xtask/src/{architecture,budgets,contracts}.rs`（层依赖、`<=250` 行、参数与公开函数数自动检查）。

---

## 二、Lockbay Agent OS 目标架构（多进程内核与冻结契约）

### 2.1 分层解耦总览

```mermaid
flowchart TB
  subgraph FE["Frontend Thin Client (Phase 3 · React 19 + TS · 仅消费冻结契约)"]
    UI["无边框可收缩 Rail/Sidebar + Chat/CLI/Split 主舞台\n(官方 Claude/Codex/Gemini Logo + 模型名/推理强度 · 进程树胶囊 · 64px 上方审批条 · 4档盾牌 · 按需右检视器)"]
    HK["hooks/ (useGoalSession · useTranscriptStream · useProcessTree)"]
    SV["services/ (agentOsApi · transcriptWs · wsClient) + types/ (Zod Strict)"]
    UI --> HK --> SV
  end

  subgraph CONTRACT["Frozen HTTP + WS Contract Boundary (schemars <-> Zod)"]
    API["REST /api/workspaces/{ws}/goals|processes|skills|approvals|asks\nWS /ws/transcript/{ws}/{goal} + /ws/events + /ws/terminal/{ws}/{proc}"]
  end

  subgraph DAEMON["lockbay-daemon (薄路由/鉴权壳) & lockbay-cli (lockbay kernel ...)"]
    ROUTES["goals.rs · processes.rs · skills.rs · kernel_rpc.rs · transcript.rs"]
    AUTH["双轨鉴权: Desktop Bearer (daemon.token)\nvs 单进程短生命期 LOCKBAY_PROC_TOKEN (agent-kernel)"]
  end

  subgraph RUNTIME["lockbay-runtime (Agent OS Kernel)"]
    PK["ProcessKernel (Root保活+交接 · fork Worker/Probe/Reviewer · pause/resume/message)"]
    TP["TranscriptParser (Claude/Codex/Gemini JSON 流解析 -> 结构化事件)"]
    IPC["ProcessIpc (ask_parent / reply / escalate -> WaitingInput)"]
    SK["SharedSkillRegistry (渐进式披露) + McpHub (lockbayd 托管复用连接池)"]
    BT["BudgetTree (目标总预算 -> 子进程切片 -> 级联熔断)"]
    MA["MergeArbiter (顺序 snapshot -> worktrees/merge.rs -> 冲突回报)"]
    GC["TwoStageGC (立即杀进程树/PTY/令牌 + 分层 Worktree TTL + 启动扫盘)"]
    PG["PolicyGate (4档 permission_mode + 只读掩码 + 永久 BLOCKED 硬阻断)"]
    OLD["既有硬化底座: ConPTY/JobObject · Unix pgid · Worktrees · child_env · Audit"]
    PK --> OLD
    TP --> PK
    IPC --> PK
    BT --> PK
    MA --> OLD
    GC --> OLD
    PG --> OLD
  end

  subgraph STORE["lockbay-store (SQLite WAL STRICT)"]
    DB["goals · goal_handoffs · processes · process_transcript_events\nprocess_asks · process_verdicts · meter_limits/requests · audit.db"]
  end

  subgraph CORE["lockbay-core (#![no_std] · PURE_DEPS)"]
    TYPES["GoalId/ProcessId · ProcessKind(4类) · ProcessState · PermissionMode\nTranscriptEventKind · ReviewVerdict · CapMask · Pure Policy"]
  end

  SV ==> API ==> ROUTES
  ROUTES --> AUTH --> PK
  ROUTES --> SK
  PK --> STORE
  TP --> STORE
  RUNTIME --> CORE
  STORE --> CORE
```

### 2.2 核心领域模型（`lockbay-core` 纯 `#![no_std]` 定义）

```rust
pub struct GoalId(SafeId);     // e.g. "goal-01j..."
pub struct ProcessId(SafeId);  // e.g. "proc-01j..." (直接复用于 Worktree / WS terminal 路径)

pub enum GoalState { Active, WaitingApproval, WaitingInput, Reviewing, Completed, Failed, Cancelled }
pub enum ProcessKind { Root, Worker, Probe, Reviewer }
pub enum IsolationMode { SharedReadOnly, SharedReadWrite, Worktree }
pub enum ContextMode { Persistent, InheritSummary, Fresh }
pub enum PermissionMode { Ask, AcceptEdits, Auto, FullAccess }

pub enum ProcessState {
    Starting,
    Running,
    Paused,           // 用户单进程微干预暂停（暂停预算时钟）
    WaitingApproval,  // 等待高危命令审批（暂停预算时钟）
    WaitingInput,     // 子进程调用 ask_parent 等待 Root/用户答复（暂停预算时钟）
    Completed,
    Failed,
    Cancelled,
    Reaped,           // OS 进程树、PTY 与令牌已销毁，仅留结构化摘要与只读回看归档
}

pub enum TranscriptKind { Text, Thinking, ToolCall, ToolResult, Diff, Status, Verdict, Handoff }
pub enum VerdictStatus { Pass, NeedsFix }
```

### 2.3 六大核心子系统详细设计

#### 1. 单仓多 Goal 并行入口 + 只读参考目录（G4）
- 同一仓库可同时存在多个 `Active` 状态的 `Goal`（默认软上限 8 个并发 Goal，可配置）。每个读写型 Goal 的 `Root` / `Worker` 均运行在独立 `.lockbay/worktrees/<proc_id>` 中互不踩踏；所有对主仓库的 Git 写/合并操作经既有 `Terminals.worktrees` 串行互斥锁保护。
- 每个 `Goal` 仅绑定 **1 个可写主仓库**（`workspace_id`），并支持声明 `reference_dirs: Vec<CanonicalReadOnlyPath>`（上限 8 个）：
  - 启动前经 `dunce::canonicalize` 规范化并校验为存在目录且拒绝敏感系统路径；
  - 注入只读清单供 Agent 查阅，策略引擎与文件沙箱对 `reference_dirs` 施加**绝对只读保护**（禁止任何写/删/Git 修改），彻底杜绝跨仓写冲突。

#### 2. 常驻 Root 保活会话 + 内核健康守护与无缝交接（G2）
- 同一 `Goal` 下 `Root` 进程常驻保活，用户后续发言通过 `POST /api/workspaces/{ws_id}/goals/{goal_id}/message` 持续投递至当前代际 `Root`（`generation = N`）。
- **内核健康守护与自动接力**：
  - 内核追踪 `Root` 的上下文使用率（来自 CLI JSON 事件或 Token 计量账本，默认阈值 80%）、连续轮次上限及非预期退出信号；
  - 触达阈值或意外崩溃时，内核原子生成一份结构化 **交接快照（`goal_handoffs` 表）**——包含原始 `Goal.prompt`、已完成进度摘要、活跃/已完成子进程树快照、已合入 SHA 与待处理审批/问答列表、最近关键决策；
  - 随即自动拉起接力 `Root`（`generation = N + 1`）并注入该交接快照，同时向 `process_transcript_events` 写入一条 `Handoff` 轻量标记事件，前端对话流保持完整连续、无断层。

#### 3. Chat 原生结构化流（Transcript）+ 原始 PTY 双轨（G1）
- **结构化解析器（`lockbay-runtime/src/kernel/transcript/`）**：
  - 在启动 Claude / Codex / Gemini 进程时优先启用各自原生结构化事件输出模式（如 `stream-json` / JSONL 事件流）并接入独立解析管道 `TranscriptParser`（按预设拆分 `claude.rs / codex.rs / gemini.rs`，每文件 ≤ 150 行），归一化为统一 `TranscriptEvent { goal_id, process_id, seq, kind, payload_json, created_at }`；
  - 事件原子追加至 SQLite STRICT 表 `process_transcript_events`（唯一键 `(goal_id, seq)`），同时将可渲染人类摘要/原始字节写入既有 `Channel` 历史供 PTY 终端视图实时呈现；
  - **独立增量流通道**：新增 `WS /ws/transcript/{ws_id}/{goal_id}?after_seq=<n>`（沿用既有 `ws-ticket` 短票据与白名单 Origin 鉴权），按 `after_seq` 补发断线漏帧并流式推送新事件，避免海量文本增量淹没 `/ws/events` 的 `broadcast::channel(1024)` 控制总线。
- **原始 PTY 100% 保留**：交互式 Shell、Custom CLI 以及所有派生的 `Root / Worker / Probe / Reviewer` 均可通过既有 `WS /ws/terminal/{ws_id}/{proc_id}` 实时附着与交互，前后端零断连支持「对话 | 终端 | 分屏」。

#### 4. 四类能力边界进程、双向 IPC 与单进程微干预（G3 + G6）
- **4 类进程能力矩阵（零虚拟工种人设，纯 OS 权限掩码）**：

| 进程类型 | Worktree 隔离 | 上下文模式 | 能力掩码（`LOCKBAY_PROC_TOKEN`） | 典型用途 |
| :--- | :--- | :--- | :--- | :--- |
| **`Root`** | 默认 Worktree（可选共享） | `Persistent`（带自动交接） | `FORK \| REVIEW \| AWAIT \| REPLY \| MERGE \| REAP \| SKILLS \| MCP_RW` | 目标统一入口、规划与汇总 |
| **`Worker`** | **独立 Worktree** | `InheritSummary` | `REPORT \| ASK_PARENT \| SKILLS \| MCP_RW`（默认 `depth <= 1` 防 Fork 炸弹） | 并行编写/重构/修 Bug |
| **`Probe`** | **无 Worktree**（`SharedReadOnly`） | `InheritSummary` | `REPORT \| ASK_PARENT \| SKILLS \| MCP_RO`（命令网关强制只读） | 秒启秒毁并发查源码/调研/静态分析 |
| **`Reviewer`** | 只读快照视图（无写入权） | **`Fresh`（强制零对话历史）** | `VERDICT \| SKILLS \| MCP_RO`（严禁写文件/Fork/Merge） | 独立验收并输出 `PASS / NEEDS_FIX` |

- **安全控制面（G6-①）**：绝不泄露桌面端 `daemon.token`（`child_env.rs` 红线不变）。内核在内存中为每个活跃进程签发 256-bit `LOCKBAY_PROC_TOKEN`（退出/取消瞬间吊销），绑定 `(workspace_id, goal_id, process_id, kind, depth, cap_mask)`。Agent 通过 `lockbay kernel <fork|probe|review|await|ask|reply|verdict|merge|reap|skill|mcp>`（`X-Lockbay-Client: agent-kernel`）与 `lockbayd` 本地回环通信，返回严格 JSON stdout，**任何进程令牌都无权审批自身命令、修改预算或访问桌面管理接口**。
- **双向 IPC `ask_parent`**：子进程遇到需求歧义或关键架构抉择时执行 `lockbay kernel ask --question "..."` -> 内核落盘 `process_asks`、将子进程置为 `WaitingInput` 并**暂停其预算时钟** -> 向 `Root` 投递结构化提问事件 -> `Root` 可直接 `lockbay kernel reply <ask_id> --answer "..."` 回复，或标记 `escalate_to_user = true` 推送至前端对话框上方审批/问答停靠条由用户答复 -> 子进程拿到回答自动恢复执行。
- **单进程微干预**：用户无需取消整棵树，可通过桌面端端点对任意子进程精确干预：
  - `POST /api/workspaces/{ws_id}/processes/{proc_id}/pause`（挂起进程/暂停预算时钟，Windows 挂起 Job / Unix `SIGSTOP` 或回合边界暂停）；
  - `POST /api/workspaces/{ws_id}/processes/{proc_id}/resume`（恢复执行）；
  - `POST /api/workspaces/{ws_id}/processes/{proc_id}/message`（向该子进程注入单条纠偏指令）；
  - 一键附着 `WS /ws/terminal/{ws_id}/{proc_id}` 接管实时 PTY。
- **全新上下文独立审查（`Reviewer`）**：`Root` 调用 `lockbay kernel review --target <proc_id|goal> --verify-cmd "..."` -> 内核以 `ContextMode::Fresh` 零历史启动只读 `Reviewer`，仅注入「原始 `Goal.prompt` + 冻结 `snapshot_commit` Diff + `verify_cmd` 实际输出」-> 审查进程通过 `lockbay kernel verdict --status pass|needs_fix --findings-json ...` 提交裁决至 `process_verdicts` -> 内核签收后立即回收 `Reviewer` 并将裁决回传 `Root`。
- **预算树与顺序 Merge 仲裁（G6-②）**：所有子进程用量与执行时长向所属 `Goal` 实时汇总，总预算耗尽触发整树级联 `Outcome::Kill`；并行 `Worker` 各自冻结 `snapshot_commit` 后，由 `Root` 按顺序调用 `lockbay kernel merge <proc_id>` 复用 `worktrees/merge.rs` 原子 `--no-ff` 合入，遇冲突立即安全回退脏合并并返回冲突文件列表交 `Root` 解决。

#### 5. 一套共享 Skills（渐进式披露）+ `lockbayd` 统一托管 `McpHub`（G5）
- **三层零破坏 Skills 发现**（完全不动 `~/.lockbay/config.toml` v1 的 `deny_unknown_fields`）：
  1. **Builtin**：内核自带能力手册（`lockbay.kernel`、`lockbay.verify`、`lockbay.diff`）；
  2. **全局用户层**：`~/.lockbay/skills.d/<id>.toml` 或 `~/.lockbay/skills.d/<id>/SKILL.md`（复用 `agents.d` 同款 `private_dir` + `nofollow` + 64 项与单文件 ≤ 32 KiB 上限）；
  3. **工作区项目层**：`<repo>/.lockbay/skills/<id>/SKILL.md`（只读加载，严格 `ConfinedRelPath` 校验）。
- **渐进式披露（Progressive Disclosure）**：
  - 进程启动仅通过只读索引文件注入轻量目录（`[{ id, name, trigger_summary, scope }]`，每个 Skill 约 20–40 Tokens）；
  - 仅当 Agent 判定当前任务匹配某 Skill 时，再通过 `lockbay kernel skill read <id>` 按需读取完整正文，彻底防止 50+ Skills 撑爆上下文窗口。
- **`lockbayd` 统一托管共享 `McpHub`**：
  - 复用 `~/.lockbay/config.toml` 既有 `mcp_servers` 声明（向后兼容增加可选独立配置文件 `~/.lockbay/mcp.d/<id>.toml` 承载启动命令/只读标签/超限配置，避免破坏 v1 `config.toml` strict schema）；
  - 由 `lockbayd` 集中维护启用 MCP Server 的常驻 stdio 进程与连接池（空闲自动休眠、崩溃受限退避重启、统一接入 `child_env` 隔离凭据与审计日志）；
  - 所有派生进程通过 `lockbay kernel mcp list` / `lockbay kernel mcp call <server> <tool> --args-json ...` 按最小权限掩码（`Probe`/`Reviewer` 仅放行标记为 `read_only = true` 的 MCP 工具）复用连接，彻底消除每次 Fork 冷启动 MCP 的开销与密钥扩散风险。

#### 6. 五路径两阶段自动回收（GC）与权限硬底线（G6-③ / ④）
- **两阶段自动回收（GC）**：
  1. **阶段一（退出即瞬时回收）**：任意进程进入 `Completed / Failed / Cancelled` 后，原子落盘 `exit_summary`、`ManualReview` 只读快照与最终用量账本，**立即强杀并 `wait` OS 进程树（Windows Job Object / Unix `-pgid`）、释放 PTY 句柄与 `LOCKBAY_PROC_TOKEN`**（状态转 `Reaped`）；
  2. **阶段二（Worktree 分层清理 + 孤儿扫盘）**：
     - `Probe` 无 Worktree、`Reviewer` 与已成功合入主分支的 `Worker` **立即**调用 `worktrees/teardown.rs` 原子销毁目录与 `refs/heads/lockbay/proc-*` 分支；
     - 未合入或失败的 `Worker` Worktree 保留短时回看窗口（至所属 `Goal` 终结或 24h TTL，先到为准），到期由后台定时 GC 清理；
     - 覆盖 **5 条全路径**（正常完成 / 失败 / 预算耗尽级联杀 / 用户取消 / 守护进程崩溃重启后启动期孤儿扫盘），确保零孤儿进程与零磁盘泄漏。
- **盾牌「完全权限（Full Access）」安全硬底线**：
  - `PermissionMode::FullAccess` 跳过常规 `REQUIRES_APPROVAL` 人工审批弹窗，实现流畅免打扰执行；
  - **永久不可豁免的三道硬底线**：① `lockbay_core::is_catastrophic_command`（`BLOCKED` 毁灭性命令永远硬阻断）；② 工作区与 `reference_dirs` 只读路径沙箱；③ 默认要求目标绑定隔离 Worktree 才允许启用 `FullAccess`，全部放行事件照常写入 `audit.db`。

---

## 三、冻结的 HTTP / WebSocket 契约总览（前后端解耦边界）

所有新增契约均由 `schemars` 生成权威 JSON Schema，前端以严格 Zod 校验消费，**100% 向后兼容既有 v1 端点**：

| 分类 | 端点 | 用途与安全边界 |
| :--- | :--- | :--- |
| **Goal 入口** | `POST /api/workspaces/{ws}/goals`<br>`GET /api/workspaces/{ws}/goals`<br>`POST /api/workspaces/{ws}/goals/{g}/message`<br>`PATCH /api/workspaces/{ws}/goals/{g}/permission`<br>`POST /api/workspaces/{ws}/goals/{g}/cancel` | 桌面端 Bearer 鉴权；创建/列举多并行 Goal（含 `reference_dirs`、`permission_mode`、`usage_limits`、`model_name`、`reasoning_effort`）、多轮续聊、动态切换 4 档盾牌权限、整树取消。 |
| **Process 树与微干预** | `GET /api/agent-os/presets`<br>`GET /api/workspaces/{ws}/goals/{g}/processes`<br>`GET /api/workspaces/{ws}/processes/{p}/{log\|review\|usage}`<br>`POST /api/workspaces/{ws}/processes/{p}/{pause\|resume\|message\|cancel}` | 桌面端 Bearer 鉴权；驱动前端进程树胶囊、单进程微干预与右侧按需检视器（`log/review/usage` 统一 `Cache-Control: no-store`）；`Goal / Process / AgentOsPreset` 均统一暴露 `model_name` 与 `reasoning_effort`（如 `low / medium / high / xhigh`，同时保持旧版 `/api/presets` 严格向后兼容），供 Composer 右下角直显「官方 Agent Logo + 当前生效模型名称 + 推理强度」。 |
| **Skills / MCP / 问答** | `GET /api/workspaces/{ws}/skills`<br>`POST /api/workspaces/{ws}/asks/{ask_id}/reply` | 只读查询共享 Skills 目录；用户回复由 Root 升级而来的子进程提问。 |
| **内核受控控制面** | `POST /api/kernel/processes/{p}/{fork\|probe\|review\|await\|ask\|reply\|verdict\|merge\|reap}`<br>`GET /api/kernel/processes/{p}/skills/{id}`<br>`POST /api/kernel/processes/{p}/mcp/{list\|call}` | **仅接受 `X-Lockbay-Client: agent-kernel` + 单进程 `LOCKBAY_PROC_TOKEN`**，逐端点校验 `cap_mask` 与 `depth`，供 `lockbay kernel` CLI 调用。 |
| **双轨 WebSocket** | `WS /ws/transcript/{ws}/{goal}?after_seq=`<br>`WS /ws/terminal/{ws}/{proc}`（复用）<br>`WS /ws/events`（向后兼容增量事件） | `/ws/transcript` 专责结构化对话流与游标重放；`/ws/terminal` 复用原通道直连任意派生进程 PTY；`/ws/events` 增量广播 `goal_updated / process_updated / process_reaped / process_ask_required / review_completed`。 |

---

## 四、Backend-First 三阶段实施路线与模块拆分（每文件 ≤ 250 生产行）

按已锁定的 **Backend-First** 顺序分三阶段推进，每阶段独立通过 `cargo fmt --check`、`cargo xtask arch`、`cargo clippy --locked --offline --workspace --all-targets -- -D warnings`、`cargo test --locked --offline --workspace` 与 `uv run --project backend python scripts/verify.py`：

### Phase 1（后端底座）：核心类型、SQLite 表、Transcript 骨架、渐进式 Skills + `McpHub` 基础与常驻 Root
- **`lockbay-core`**：新增 `agent_os.rs`（≤ 180 行：`GoalId / ProcessId / ProcessKind(4类) / ProcessState / PermissionMode / TranscriptKind / ReviewVerdict / CapMask` 与状态转移纯校验）。
- **`lockbay-store`**：新增 `goals.rs`（≤ 200 行：`goals / goal_handoffs`）、`processes.rs`（≤ 220 行：`processes / process_verdicts / process_asks`）、`transcript.rs`（≤ 180 行：`process_transcript_events` STRICT 表 + `after_seq` 游标分页查询）；增量扩展 `usage.rs` 支持按 `goal_id / process_id` 汇总（原 `tasks` 表零改动）。
- **`lockbay-runtime`**：
  - `skills/{mod,registry,disclosure}.rs`（三层发现 + 轻量索引 + 按需 `read`）；
  - `mcp_hub/{mod,pool,client}.rs`（`lockbayd` 集中托管 stdio MCP 连接池、空闲休眠与只读掩码校验）；
  - `kernel/{mod,token,root_guard,policy_gate,transcript/{mod,claude,codex,gemini}}.rs`（解除手动/编排互斥、单进程 `ProcessToken` 签发/吊销、4 档 `PermissionMode` + 永久 `BLOCKED` 硬阻断、Root 常驻保活与上下文阈值/崩溃自动交接快照、三家 CLI 结构化 JSON 解析器）。
- **`lockbay-daemon` & `lockbay-cli`**：新增 `goals.rs / processes.rs / skills.rs / transcript.rs / kernel_rpc.rs`（均 ≤ 220 行，`api.rs` 仅新增 `.merge(...)` 维持 ≤ 250 行）；`lockbay-cli` 新增 `kernel` 与 `goal` 子命令；冻结 Phase 1 `schemars` JSON Schema 契约。
- **零回归门禁**：既有 125+ Rust 单测/集成测、回环对比基线与 `config.toml` v1 测试 100% 原样通过。

### Phase 2（后端调度闭环）：自主 Fork（Worker/Probe/Reviewer）、双向 IPC、单进程微干预、预算树与两阶段 GC
- **`lockbay-runtime/src/kernel/`**：
  - `fork.rs`（≤ 210 行：`Worker` 独立 Worktree + `Probe` 零 Worktree 只读秒启 + 并发/深度硬上限）；
  - `ipc.rs`（≤ 190 行：`ask_parent` -> `WaitingInput` 暂停预算时钟 -> `Root` 回复或升级用户）；
  - `intervention.rs`（≤ 160 行：单进程 `pause / resume / message` 控制）；
  - `reviewer.rs`（≤ 200 行：`ContextMode::Fresh` 零历史 Review Bundle 构建 + 只读策略强制 + `ReviewVerdict` 签收即回收）；
  - `budget_tree.rs`（≤ 190 行：目标总预算切片、子进程用量向上归集与整树级联熔断）；
  - `merge_arbiter.rs`（≤ 180 行：顺序调用 `worktrees/merge.rs` 合入与冲突安全回退）；
  - `gc.rs`（≤ 210 行：5 路径两阶段自动回收 + 24h TTL 后台清理 + daemon 启动期孤儿进程/Worktree 扫盘）。
- **无头端到端验收**：完全脱离前端，经 `lockbay-cli` 与 Rust 集成测试实测：① 单仓双 Goal 并行 + `reference_dirs` 只读阻断写回；② Root 自动交接（`generation 1 -> 2`）；③ Root 并行 Fork `Worker` + `Probe` + `ask_parent` 双向问答 + 单进程 `pause/message`；④ `Fresh Reviewer` 输出 `NEEDS_FIX -> 修复 -> PASS`；⑤ 顺序 `merge` + 5 路径两阶段 GC 后 0 孤儿进程、0 残留 Worktree。

### Phase 3（前端薄客户端收口）：按冻结契约落地极简 Chat / CLI 双模式 UI
- 严格遵循 [CHAT_DUALMODE_UI_SPEC.md](./agent-os-ui/CHAT_DUALMODE_UI_SPEC.md) 与 `components -> hooks -> services -> types` 四层架构（每文件 ≤ 250 物理行、零 `any`、`knip` 零死代码）：
  - 新增 `types/agentOs.ts`、`services/{agentOsApi,transcriptWs}.ts`、`hooks/{useGoalSession,useProcessTree,useGlobalShortcuts}.ts`；
  - 交付无边框可收缩 `AppRail` + 侧栏、官方真实 Claude/Codex/Gemini Logo + 当前生效模型名称与推理强度（`AgentBrandIcon.tsx` 消费后端 `model_name` 与 `reasoning_effort`，如 `Claude Opus 4.6` `High ▾` / `GPT-5.3-Codex` `XHigh ▾` / `Gemini 2.5 Pro` `Medium ▾`，工作树隔离信息留框外底条）、居中无厚框 Chat/CLI/Split 主舞台（复用 `TerminalSplitGrid.tsx:125` 稳定挂载 key 零断连）、Composer 上方 `任务/进程树` 胶囊与 `64px` 精简审批/问答条、`🛡️` 4 档权限切换器、按需滑出右侧检视器与 `Ctrl+K` 命令面板；
  - 同步修复 `CloseConfirmModal.tsx:127` 与 `StartupGuard.tsx:88` 两处既有缺陷；旧 `agent-1..4` 固定槽位降级为高级终端兼容入口并保持既有 186+ 前端测试平稳过渡。

---

## 五、Phase 1 后端底座开工第一批最小切入点建议

建议 Phase 1 按以下 **3 个可独立编译验收的微批次** 启动，确保每步增量可控且随时全绿：
1. **Batch 1A（纯契约与存储底座）**：落地 `lockbay-core/src/agent_os.rs`（4 类进程、状态机、权限档位、能力掩码单测）+ `lockbay-store/src/{goals,processes,transcript}.rs`（SQLite STRICT 表与游标查询单测），零触碰既有运行逻辑。
2. **Batch 1B（共享 Skills 渐进式披露 + `McpHub` 基础 + 单进程 `ProcessToken`）**：落地 `lockbay-runtime/src/{skills,mcp_hub}` 与 `kernel/token.rs` + `kernel/policy_gate.rs`（验证 4 档 `PermissionMode` 永远保留 `BLOCKED` 硬阻断、`reference_dirs` 绝对只读与 `child_env` 零凭据泄露）。
3. **Batch 1C（常驻 Root + Transcript 双轨 + 冻结 HTTP/WS 路由）**：落地 `kernel/{root_guard,transcript}` 与 `lockbay-daemon/src/{goals,processes,skills,transcript,kernel_rpc}.rs`，跑通“单 Goal 发起 → 原生结构化 Transcript 推送 + PTY 同步附着 → 阈值自动交接 → 退出两阶段回收”闭环并冻结 `schemars` 契约。
