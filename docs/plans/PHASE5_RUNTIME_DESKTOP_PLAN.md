# PHASE5_RUNTIME_DESKTOP_PLAN.md — Lockbay Phase 5 运行时与桌面端真机闭环定稿方案

> **状态**：✅ Phase 5 已落地（已 100% 吸收 `pi Astra(high)` 独立审核全部 **6 P0 / 10 P1 / 4 P2** 与 4 项锁定默认架构裁决）：Batch 5A-1 / 5A-2 / 5B / 5C 已于历史基线 `430aa032` 通过离线门禁与双路复验；本轮收尾改动（Codex resume 参数校准、Tauri 受管退出等待、烟测脚本 S1–S3 收紧与文档口径校正）已完成实测，未提前宣称通过双路复验，实测记录见本轮收尾报告。Windows 实测实况：`tauri build --no-bundle` 产出 release 可执行文件且 `scripts/smoke_desktop_bundle.py --mode no-bundle` 5/5 通过（lifecycle / natural / tray / external / rapid；S1–S3 收紧后的复跑记录见本轮报告），离线 `tauri build` 已产出 MSI 与 NSIS 安装包，但本机非管理员会话静默安装尝试失败（无残留），`--mode installed` 烟测未运行。本机三家真实 CLI 实测实况：Claude Code `2.1.348` 参数/流式/续接/用量解析全匹配；Codex CLI `0.178.0` 已实测修复 `resume -s` → `-c sandbox_mode=...`（替代模型通过，本机 ChatGPT 账号默认模型 `gpt-5.3-codex` 受限）；Gemini CLI 本机未安装，保持 D3 `provider_cli_unverified` fail-closed。
> **基线**：`E:/item/myAgent`（分支 `main`，`HEAD 430aa032ff8dd91796f1ebf5bef373c7c532be99`，Rust `1.100.0`、Tauri `2.12.7` / `tauri-plugin-shell 2.6.0`、React `19` / TypeScript `5.8+`）
> **上游总纲**：[README.md](../../README.md) · [CHAT_DUALMODE_UI_SPEC.md](./agent-os-ui/CHAT_DUALMODE_UI_SPEC.md) · [SECONDARY_PAGES_UI_SPEC.md](./agent-os-ui/SECONDARY_PAGES_UI_SPEC.md) · [API.md](../specs/API.md) · [CONFIGURATION.md](../operations/CONFIGURATION.md)
> **北极星与硬红线**：单入口多进程 Agent OS（多进程而非多工种）、前后端严格分离（低耦合高内聚）、**Backend-First**、个人独立项目；Rust 依赖方向 `store -> core`、`runtime -> core/store`、`daemon/cli -> core/runtime`（二者禁止直读 `store`），`src-tauri` 独立于 workspace 且保持薄壳白名单；前端四层单向依赖 `components -> hooks -> services -> types`；生产文件 ≤ 250 行（`src-tauri/src/*.rs` 含单测总物理行 ≤ 250）、每函数 ≤ 5 参数（Rust 含 `self`）、每模块/impl 公开函数 ≤ 5、前端认知复杂度 ≤ 12、零显式 `any`、`knip = 0`；全量通过 `cargo xtask arch` 与 `python scripts/verify.py`。

---

## 0. 已拍板的 4 项核心架构裁决（冻结，直接指导实施）

| 编号 | 决策主题 | 锁定结论与强制前提 |
| :---: | :--- | :--- |
| **D1** | **多 Provider 会话执行形态** | **采纳 A（Adapter 双模式）**：结构化输入输出优先，按具体 Provider 版本与能力决定常驻或单轮。内核区分**逻辑 Root**（每代固定 `process_id`、cwd、Worktree、累计 `turns`）与**每轮 OS 执行**；Turn-scoped 回合正常结束后进入内部 `IdleForTurn`（对外映射既有 `WAITING_INPUT`），暂停预算时钟、释放 OS Child、撤销旧进程令牌、下轮按 Goal 串行重签新令牌续接，**正常回合绝不消耗交接代数**。 |
| **D2** | **桌面单实例与 App Identifier** | **采纳 A（有限放行官方 `tauri-plugin-single-instance`）**：置于 Tauri 启动最早期（先阻止第二实例再引导 sidecar），二次启动复用 `show_main_window` 聚焦原窗并**忽略不受信的二次 `argv` / `cwd`**；仅改 `src-tauri/Cargo.toml`、`src-tauri/Cargo.lock` 与 `xtask/src/shell.rs` 精确依赖白名单并补拒绝其他依赖测试。**`src-tauri/tauri.conf.json` 的 `com.agentharness.desktop` 标识本阶段暂保留不改**（避免无迁移重置存量 Windows WebView 偏好目录，不提前加拒绝旧标识门禁）。 |
| **D3** | **权限边界与执行策略（Fail-Closed）** | **采纳附带拒绝条件的 A**：按 `(provider, version, os, launch_or_resume, role, isolation_mode, permission_mode)` 冻结能力矩阵，以 `lockbay-core/src/agent_os/policy.rs:112-175` 为下限，组合约束取最严。**任何无法由可验证沙箱或受控工具通道保证的组合在启动前明确禁用并返回原因**，绝不将未验证权限默认当作已生效；受限派生不得无条件执行任意 `custom_cmd` 或 shell；降权必须在下一次执行前生效（必要时终止并重建）。 |
| **D4** | **终态 Goal 恢复语义（P0-4）** | **严格保持终态不可逆**（不动 `lockbay-core/src/agent_os/state.rs:30-49` 单向终态不变量）：`POST /api/workspaces/{ws_id}/goals/{goal_id}/resume` **创建关联新 Goal 并返回新 `GoalView`**，原 Goal 记录、账本与审计一字不动；服务端记录来源 Goal、可恢复失败原因、最后确认游标与幂等键，**绝不直接执行来自数据库或 Transcript 的历史命令**。 |

---

## 一、Phase 1–4 实测现状与缺口审计（绑定基线源码）

> **实测口径说明（对齐 P2-3）**：本节源码引用基于实施前基线 `590c86b9` 静态核验（历史审计记录，Phase 5 当前落地基线为顶部 `430aa032`）；本机三家真实 CLI 实测实况：Claude Code `2.1.348` 参数/流式/续接/用量解析全匹配，Codex CLI `0.178.0` 协议/续接/用量实测通过并将 resume 不接受的 `-s` 校准为 `-c sandbox_mode=...`（替代模型通过，本机 ChatGPT 账号默认模型 `gpt-5.3-codex` 受限），Gemini CLI 本机未安装故保持 D3 `provider_cli_unverified` fail-closed；Windows 打包与实包烟测实况以顶部状态说明为准。文中缩写：`K`=`crates/lockbay-runtime/src/kernel`、`R`=`crates/lockbay-runtime/src`、`S`=`crates/lockbay-store/src`、`D`=`crates/lockbay-daemon/src`、`F`=`frontend/src`、`T`=`src-tauri/src`。

### 1.1 多 CLI Provider 运行时、权限边界与结构化 Transcript 缺口

| 缺口 | 精确源码位置 | 现状事实与产品阻塞 |
| :--- | :--- | :--- |
| **只读与审批缺少真实执行边界** | `K/child_prep.rs:71-88, 158-202`<br>`K/policy_gate.rs:49-61`<br>`K/verify_cmd.rs:121-138`<br>`K/fork.rs:41-100` · `K/reviewer.rs:88-105`<br>`K/service_mutations.rs:91-137` | `PolicyGate::new` 仅在建 Goal 时校验一次即丢弃，覆盖不到 Provider 后续工具调用；`Probe/Reviewer` 直接以原仓为 cwd；`fork`/`reviewer` 转发 `custom_cmd` 且 `model.rs:127-140` 绕过预设分支；改权限只写库不刷新运行中配置，交接仍克隆旧配置。 |
| **模型展示名、协议模式与自定义脚本耦合** | `K/model.rs:11-36, 121-163, 185-190`<br>`K/wire.rs:195-223` · `K/child_prep.rs:41-61`<br>`F/components/ChatComposer.tsx:96-106`<br>`D/tests/agent_os_batch_1c.rs:243-253, 970-1048` | `default_preset_model` 返回展示名且 `ChatComposer` 显式回传，导致展示名直接拼入 `--model`；换 Provider 仍继承父模型/推理档位；`reasoning_effort` 未下发 CLI 标志；`Root` 强假设常驻明文 stdin，且 `stdout` EOF/读错直接触发最多 4 次自动替换（共 5 代），未判断真实退出码；同时既有集成测试以官方 preset + `custom_cmd` 期望明文与 5 代回收，不能粗暴破坏。 |
| **Windows 包装、同包 CLI 查找与令牌边界** | `R/manual/launch.rs:141-163, 175-183`<br>`R/pty/windows/argv.rs:45-60`<br>`K/root_guard.rs:180-190` · `K/child_spawn.rs:166-176`<br>`R/discovery/executables.rs:12-69`<br>`crates/lockbay-cli/src/main.rs:58-68` | `kernel` 走 `Command` 管道而非 PTY，不可把 `shell_line` 二次转义，亦不可把多行 prompt/审查 JSON 拼入 argv；打包态未对同包 `lockbay[.exe]` 做规范绝对路径与可信父目录注入；`lockbay-cli` 在分派 `Command::Kernel` 前调用 `resolve_token`，无意回退读取用户目录 `daemon.token`。 |
| **输入闭环、管道阻塞与 `stderr`/脱敏泄漏** | `K/root_guard.rs:219` · `K/child_spawn.rs:221`<br>`K/root_monitor.rs:67-119` · `K/child_monitor.rs:57-101`<br>`K/transcript/mod.rs:54-82` · `K/service.rs:63-74` | 启读线程前同步写首条且忽略错误；`stderr` 仅排空丢弃导致报错静默；stdout 原始行直推终端、未识别行降级 raw 文本、部分事件原样复制 JSON 落库与广播，且 `.lockbay/runtime` 位于工作区内，存在多路明文密钥/控制字符泄漏面。 |
| **用量幂等、预算判定与长会话分页/日志保留** | `K/budget_tracker.rs:61-121`<br>`S/usage/agent_os_requests.rs:18-115` · `S/usage.rs:85-96`<br>`D/transcript.rs:23-61, 83-136, 150-207`<br>`F/hooks/useResidentTranscript.ts:23-39`<br>`K/gc_worktree.rs:110-127` · `R/manual/hub.rs:33-50` | 用量按随机 `request_id` 每行新增且失败静默，漏掉 Claude `/message/usage` + `total_cost_usd`、Gemini `stats`、Codex 缓存子集；`read_all_after` 全量累积且无反向/尾部窗口分页；`process_log`/`review` 仅驻内存且 128 通道不回收有输出已结束进程，终态/取消路径直接清 `runtime` 目录。 |
| **Provider 诊断与旧前端 `.strict()` 契约** | `F/types/settingsDefaults.ts:53-70`<br>`F/hooks/useDaemonDiagnostics.ts:10-46`<br>`D/secondary/settings.rs:53-68` | `DiagnosticsSchema` 使用 `.strict()`，任何直接给 `/api/diagnostics` 加字段都会导致旧前端解析失败进入 `uncertain`；且 `useDaemonDiagnostics` 每 15s / 窗口 focus / 进程事件都会轮询，不能挂载重型 CLI 探测。 |

### 1.2 Tauri v2 桌面薄壳、单实例、优雅退出与冷启动打包缺口

| 缺口 | 精确源码位置 | 现状事实与产品阻塞 |
| :--- | :--- | :--- |
| **健康指纹非归属证明** | `D/api.rs:166-180, 203-209` · `D/security.rs:128-186`<br>`T/daemon_bootstrap.rs:159-179` · `T/lib.rs:53-70, 194-215` | `/api/health` 字段公开；仅 TCP 连通或 HTTP 200 无法排除异进程冒充、旧实例或换主，误复用后前端会把新读取的磁盘 `daemon.token` 发往未验证监听者。 |
| **托盘、强停失败与外部 daemon 退出不一致** | `F/hooks/useLockbayState.ts:194-221`<br>`F/hooks/useCloseGuard.ts:91-115`<br>`T/lib.rs:17-25, 124-130, 163-219`<br>`D/main.rs:55, 143-144, 179-186` · `D/api.rs:57-75`<br>`K/service_ops.rs:214-229` | 托盘 `quit` 直调 `app_handle.exit(0)` 绕过确认；`forceStopAll` 只停旧工作区编排器、忽略 `allSettled` 失败且漏杀 Agent OS Goal；`useCloseGuard` 停止失败仍销毁窗口；`ensure_backend_running` 未传 `--ephemeral-parent-pid` 且未优雅停受管 sidecar（`RunEvent::Exit` 中等待父死会互等，直接 `kill()` 又跳过优雅清理）。 |
| **打包冷启动默认目录与主线程探活阻塞** | `T/daemon_bootstrap.rs:167-174` · `T/lib.rs:72-84`<br>`D/main.rs:139-143` · `R/registry.rs:131-156`<br>`S/workspace_lease.rs:14-30` · `R/workspace.rs:14` | 未指定 `--workspace` 时 `lockbayd` 默认挂载 `.` 并写 `.harness/workspace.lock`，从只读安装目录启动会在监听前失败或污染无关目录；`.setup()` 同步阻塞 5s 且 `/api/health` 含最高 10s Git 探活。 |
| **缺少单实例与安装后 GUI 烟测** | `T/tauri.conf.json:5` · `src-tauri/Cargo.toml:2`<br>`.github/workflows/release.yml:24-33, 113-200`<br>`scripts/verify.py:162-194` | 无桌面单实例防双开；`verify.py` 仅用临时 0 字节 stub 做 `tauri check/clippy`，虽已有 `release.yml` 打包工作流，但缺安装后 GUI、二次启动聚焦、WebView 鉴权、隐藏/托盘/强停/父死退出回归脚本（且包名为 `lockbay-desktop`，不能假定固定 `Lockbay.exe`）。 |

### 1.3 旧版固定 `agent-1..4` 静态槽位与兼容层退场评估

- **必须保持稳定的后端 v1 与门禁资产**：`D/api.rs:157-165`（`/agents/*`、`/tasks/*`、`/orchestrator/*`）、`R/slots.rs:38-48`、`R/manual/lifecycle.rs:52-178`、`xtask/src/parity.rs:6-71`（`protocol.ts` 5 枚举）、`xtask/rules/retired.yml`、`tests/loopback/current_visible_semantics.py` 以及全部旧环境/头回退（含 `D/main.rs:68-73`、`D/security.rs:141-146, 170-173, 222-223`、`R/manual/launch.rs:28-39`、`crates/lockbay-cli/src/client.rs:31-47`、`T/daemon_bootstrap.rs:48-60`、`F/services/apiTransport.ts:15-19`）——**Phase 5 零破坏保留，留待 Phase 6 统一评估退场**。
- **可安全收缩的前端主视图耦合**：
  1. `F/components/WorkspaceSidebar.tsx:133-209` & `WorkspaceTreeNode.tsx:197-239`：保留工作区标题、切换、忙态、审批与搜索，将固定 `agent-1..4` 槽位树与 `TaskBoard` 拆出独立可折叠兼容区（默认收起，尊重已存用户偏好）；
  2. `F/components/Toolbar.tsx:92-117` & `WorkbenchToolbar.tsx:62-71`：同步收拢 `RunControlGroup`，仅在手动槽位兼容视图按需呈现；
  3. `F/hooks/useAttachedProcessCli.ts:43, 51-68` & `useWorkbenchSessionPrefs.ts:26, 120` & `WorkbenchStage.tsx:121-142`：传入当前 `stageMode`，仅在首次进入或同一 Goal Root 切代时跟随 `root_process_id`，绝不抢夺用户手动选择或重新附着刚解除的进程；
  4. `F/components/DesignSelectionCard.tsx:105-130` & `F/hooks/useWorkbenchControllers.ts:72-81`：Design Mode 优先预填用户可见、脱敏文本至新 Goal 草稿（不修改既有原稿、绝不向严格 `CreateGoalRequest` 偷塞 `design_assets`），保留旧任务卡兼容入口。

---

## 二、Phase 5 范围边界

### In-Scope
1. **真实多 Provider 运行时与安全执行边界（Batch 5A）**：完成 Claude / Codex / Gemini 能力矩阵与 fail-closed 权限门控、双模式逻辑 Root 会话、Windows 安全包装与同包可信 `lockbay` 查找、`lockbay-cli` 令牌路径隔离、统一白名单脱敏投影与私有日志归档、幂等真实用量/费用计量、Transcript 尾部/反向分页、关联新 Goal 恢复、独立受保护 Provider 诊断端点与 daemon 生产默认无/上次有效工作区启动。
2. **Tauri v2 桌面薄壳与跨工作区优雅退出闭环（Batch 5B）**：完成跨工作区停止契约 `POST /api/agent-os/shutdown-active`、自启优先与私有归属握手、非阻塞引导、`tauri-plugin-single-instance` 单实例聚焦、托盘与关闭弹窗统一确认/停止语义、受管 sidecar 优雅停机 + 父 PID 崩溃兜底，以及复用 `release.yml` 链路的隔离桌面烟测。
3. **前端交互收口与旧版静态槽位降噪（Batch 5C）**：消费 5A/5B 已冻结契约，落地长会话有界分页（历史回填不滚底）、`proc-*` 禁用终端双路输入 + 显式纠偏栏、关联恢复与 `stderr` 安全摘要呈现、侧栏/顶栏旧版槽位折叠与 Design Mode 文本预填。

### Out-of-Scope
- 不删除任何 v1 后端路由、不改 `xtask/src/parity.rs` 既有 5 枚举与 `xtask/rules/retired.yml`；
- 不更改 `src-tauri/tauri.conf.json` 的 `com.agentharness.desktop` 标识，不提前加拒绝旧标识门禁；
- 不向三家 CLI 注入各自易变的外部 PreToolUse/PostToolUse 协议桥接（能力矩阵未证明等价的权限组合按 D3 直接 fail-closed 禁用）；
- 不修改 `~/.lockbay/config.toml` v1 / `policy.toml` v1 的 `deny_unknown_fields` 契约，不开放桌面端对 `proc-*` Worktree 裸合并/裸手动 GC；
- 不在本阶段实现自动更新器或商业签名发布。

---

## 三、P0 安全与数据边界强制规范（实施前置硬门槛）

以下 6 项 P0 为对应能力启用的绝对前提，任一未闭环不得宣称该批次完成：

1. **P0-1 只读与审批真实执行边界（Fail-Closed）**
   - 冻结能力矩阵 `ProviderCapability(provider, version, os, launch_or_resume, role, isolation_mode, permission_mode) -> Supported(flags) | Unsupported(reason)`，以 `lockbay-core/src/agent_os/policy.rs:112-175` 为下限，多重约束取最严。
   - 只读边界（`Probe`、`Reviewer`、`shared_read_only` Root、`reference_dirs`）必须覆盖原仓、参考目录、控制面数据与任何派生进程；无法由可验证沙箱或受控工具通道保证的组合在启动前**明确拒绝并返回原因**。
   - 受限派生（`Worker` / `Probe` / `Reviewer`）严禁无条件执行任意 `custom_cmd` 或 shell；保留既有集成测试的受信任自定义脚本兼容边界（显式标记 `trusted_custom_script`，仅在显式允许路径生效，不绕过只读/角色约束）。
   - `PATCH .../goals/{g}/permission` 降权必须在**下一次执行前生效**（常驻进程必要时终止当前执行实例并按新权限重建；同步刷新逻辑 Root 配置，交接不再克隆旧权限）。
   - 验收必须验证**真实文件不可写、无审批写入被拒、跨角色/恢复零提权**，绝不仅断言命令行参数字符串。

2. **P0-2 Windows 安全包装、单通道输入与凭据隔离**
   - 优先解析可信原生可执行文件或已验证启动器；若为 Windows `.cmd`/`.bat`，仅允许固定受限语法（经校验的路径、模型 slug、枚举、会话 ID），显式拒绝前导选项（`-`/`/` 伪装）、NUL、危险元字符及有损编码，并明确列出被拒绝的合法特殊路径；**绝不将 PTY `shell_line` 交给 `Command` 二次转义**。
   - 用户消息、多行上下文、交接快照与 `Reviewer` JSON 审查包一律经**受支持的 `stdin` 或专用输入协议单次发送**，严禁拼入命令行 argv（杜绝进程列表泄漏与长度限制）；无安全输入通道的组合标记为不支持。
   - 同包 `lockbay[.exe]` 查找：验证 `current_exe().parent()` 下真实文件的规范绝对路径、常规文件类型与可信父目录，拒绝相对路径/空段/工作区同名程序抢占；**仅在 Root/Child 进程环境副本**按 Windows 大小写去重合并 `PATH`（原生 `split_paths`/`join_paths`），受控调用优先绝对路径；开发态与 POSIX 单独验证，同目录缺失时显式降级；不改全局 `PATH`、不放宽 `child_env::inherited()`、`extra_env` 禁止覆盖保留键。
   - 修复 `crates/lockbay-cli/src/main.rs:58-68`：**先分派 `Command::Kernel`（仅消费 `LOCKBAY_PROC_TOKEN`），再为其余命令调用 `resolve_token`**；进程上下文禁止自动回退到 desktop 命令；保留 `D/kernel_rpc.rs:35-91` 进程绑定、能力校验与桌面令牌拒绝。

3. **P0-3 健康指纹与私有归属证明（防误发 Bearer）**
   - 严格区分 **自启受管 / 可信外部复用 / 端口冲突** 三态：生产默认优先自启，经受控子进程通道确认成功监听、实例标识与预期父 PID，并保留新令牌轮换、早退与超时检查。
   - 外部复用须具备**独立、可验证且不先发送 Bearer 的归属证明**（如本机私密目录内由受信任 daemon 签发的实例挑战/握手校验）；未具备可验证证明时拒绝自动复用（显式保留 `--dev`/开发态路径）。
   - 重连与实例更替时重新校验归属并清除旧内存凭据，限定仅向受信主窗口与受信页面来源注入脚本；探测严格限制总时长、单次读写超时、最大响应字节与禁止重定向，正确处理 TCP 拆包并区分「未监听」与「异进程占用」。
   - 薄壳内使用固定私有握手协议（不自制完整 HTTP/JSON 协议栈）。

4. **P0-4 终态不可逆与关联新 Goal 恢复**
   - 保持 `lockbay-core/src/agent_os/state.rs:30-49` 所有终态不可转出；`POST /api/workspaces/{ws_id}/goals/{goal_id}/resume` 创建**关联新 Goal** 并返回新 `GoalView`（`201 Created`），原 Goal 记录、用量账本与 `audit.db` 一字不动。
   - 独立会话元数据表持久化 `source_goal_id`、`failure_reason`、`confirmed_seq`、`idempotency_key` 与受限恢复资格；默认仅允许**可恢复中断**（如 daemon 重启扫盘中断、瞬态进程崩溃），明确拒绝已取消、预算耗尽与权限失败。
   - 预算续算或重新授权显式传入，缺失历史配置（如 `max_turns`/时限）绝不静默放宽；需要文件连续性时须在 GC 清理前保护可恢复工作成果，否则界面明确告知「仅恢复对话上下文，未恢复未合入文件变更」；**严禁直接执行来自数据库或 Transcript 的历史命令**；覆盖延迟打开工作区、并发双击幂等与启动失败回滚。

5. **P0-5 全通道统一白名单投影脱敏与私有日志根**
   - 所有输出（stdout、stderr、Transcript 入库/广播、`exit_summary`、Terminal 通道、回看、诊断）在进入任一存储或传输通道前，统一经过**字段白名单投影 + 跨块流式秘密脱敏**（覆盖 `Bearer`、`lbp_`、WS 票据、配置密钥、宿主机敏感绝对路径、提示与工具敏感载荷、ANSI/OSC 控制序列；不以仅去控制字符的 `sanitize_log_field` 代替脱敏）。
   - `stderr` 默认只向前端发送分类、截断标识与安全摘要；原始诊断仅按需短存于受限私有目录。Provider 会话 ID 仅保存在可信内部映射表，前端列表仅暴露 `can_resume` 与原因码；**禁止提供不受限的原始未脱敏输出切换**。
   - 进程日志移至独立私有安全根（`<data_dir>/process-logs/`，对齐 `R/personal/permissions.rs:7-122` 受限 ACL + 拒绝符号链接/重解析点/路径置换），绑定 `(workspace_id, goal_id, process_id)` 并经 DB 校验归属，限权创建、原子替换、限量读回。

6. **P0-6 统一退出确认、跨工作区停机契约与零孤儿保障**
   - 区分两类用户意图：**隐藏窗口（保留托盘后台运行）** 保持零打断；**托盘退出与主窗口销毁** 共用同一确认与停止流程。
   - 后端统一新增受保护端点 `POST /api/agent-os/shutdown-active`（桌面 Bearer + `X-Lockbay-Client: desktop-ui` + 父 PID 校验 + `no-store`）：由 daemon 按**真实挂载工作区与活跃内核注册表**先置入「停机封锁态」阻止新建/派生/交接/恢复 → 排空 `SpawningSet` 在途预留 → 取消并回收全部活跃 Goal/子进程、撤销令牌、处理未答 asks → 停止旧版手动与调度槽位 → 复核剩余项，返回 `{ workspaces: [{ workspace_id, stopped_goals, stopped_slots, failed, remaining }], can_exit, all_stopped }`（幂等可重试；不虚夸一律 3s，遵循实际 10s 工作树锁/Git 耗时上限）。
   - 前端停止失败时**保留窗口并呈现失败明细与重试/独立显式强退**（保留 `useCloseGuard.test.ts:97-123` 低层强退行为测试，在其上新增确认前置协调层）。
   - 桌面薄壳仅对**本壳持有句柄的受管 daemon** 经私有关闭信号触发优雅停机（异步等待确认 + 超时兜底强杀；`--ephemeral-parent-pid` 看门狗专责桌面异常崩溃兜底，杜绝 `RunEvent::Exit` 互等）；**外部复用 daemon 绝不自动强杀或无提示停止其他会话**。补充 Windows Job 附加失败（`git_exec.rs:51-81` `Guard(None)` 路径）与快速并发派生的零孤儿验证。

---

## 四、Backend-First 冻结顺序与三批次原子实施计划

> **硬性冻结顺序**：**5A 先冻结服务端行为**（能力矩阵、逻辑会话、输入/退出、用量、分页、日志、关联恢复、独立 Provider 诊断、默认冷启动目录）→ **5B 先完成跨工作区停止契约再接 Tauri 桌面薄壳与真机打包烟测** → **5C 只消费 5A/5B 已落地能力**（禁止在 5C 首次发明分页参数、停止响应、摘要模式或附件字段）。

### 高压文件「先拆再加」预算矩阵

以下基线文件已逼近或达到 250 行上限，实施对应批次前必须**先拆出独立内聚子模块再增量接线**：

| 批次 | 基线高压文件（Rust 为生产行；薄壳/前端为物理行） | 强制先拆方案 |
| :---: | :--- | :--- |
| **5A** | `K/child_spawn` (249)、`root_guard` (242)、`child_proc` (240)、`handoff` (245)、`service_ops` (247，两 impl 已各 5 公开方法)、`service_mutations` (239)、`intervention` (238)、`ipc` (232)、`budget_tree` (239)、`S/blackboard` (244)、`S/processes/record` (227)、`D/api` (250)、`D/goals` (215)、`D/transcript` (218) | 拆出 `K/provider/*`、`K/exec_handle.rs`、`K/input_queue.rs`、`K/exit_merge.rs`、`K/resume.rs`、`K/redaction.rs`、`K/process_log.rs`、`K/provider_probe.rs`、`S/agent_sessions.rs`、`S/transcript_page.rs`、`D/transcript_replay.rs`；新路由挂载于 `goals.rs`/`secondary.rs`，零增加 `D/api.rs` 行数；新查询使用参数结构体 + 独立 `impl` 块。 |
| **5B** | `T/daemon_bootstrap` (247)、`T/lib` (220)、`xtask/src/shell.rs` (225)、`F/hooks/useLockbayState` (250)、`F/hooks/useCloseGuard` (249) | `T/daemon_bootstrap.rs` 将 57 行单测以 `#[cfg(test)] #[path = "..."]` 外置至 `src-tauri/tests/`（不破坏 3 文件白名单）；抽离 `F/hooks/shutdownCoordinator.ts` 与 `D/shutdown.rs`；`src-tauri/src/` 严禁新增第 4 个 `.rs` 文件。 |
| **5C** | `F/hooks/useGoalSession` (245)、`WorkspaceSidebar` (240)、`WorkspaceTreeNode` (244)、`TerminalPane` (233)、`ChatTurnItem` (243)、`ChatTimeline` (207) | 抽离纯状态合并 `goalSessionHelpers.ts`、侧栏兼容折叠 `LegacySlotsSection.tsx`、状态行组件 `ChatStatusRow.tsx`（含 JSX 放 `.tsx`，纯格式化放 `.ts`）与 `ProcessCliBar.tsx`。 |

---

### Batch 5A（Backend Core）：多 Provider 真实适配器、双模式会话与存储/分页/诊断闭环

**核心交付与问题闭环**：关闭 **P0-1 / P0-2 / P0-4 / P0-5** 与 **P1-1 / P1-2 / P1-3 / P1-4 / P1-5 / P1-6 / P1-8 / P1-9 / P1-10**。

1. **Provider 能力矩阵与安全启动（`K/provider/{mod,capability,claude,codex,gemini,win_cmd}.rs`，每文件 ≤ 180 行）**
   - 区分预设展示名、CLI 实际 model slug、用户显式覆盖与按供应商支持的 `reasoning_effort`；跨供应商派生时重置隐式继承（P1-10）。
   - 按 D3 冻结能力矩阵，fail-closed 拒绝无保障的 `(provider, version, os, role, isolation, permission_mode)` 组合；将 `trusted_custom_script` 传输方式与解析格式分离，100% 保留 `agent_os_batch_1c.rs` 等既有受信任脚本测试的明文与 5 代回收语义（P0-1、P1-10）。
   - `win_cmd.rs` 实现 Windows 原生优先 + 受限批处理验证（拒前导选项/NUL/元字符/有损编码、禁拼 prompt/JSON 入 argv）与同包 `lockbay[.exe]` 规范路径验证 + 进程副本 `PATH` 大小写去重合并（P0-2）。
   - `crates/lockbay-cli/src/main.rs` 改为先分派 `Command::Kernel`，再对 desktop 命令调用 `resolve_token`（P0-2）。

2. **逻辑 Root 双模式会话与无死锁输入/退出管道（`K/exec_handle.rs`、`K/input_queue.rs`、`K/exit_merge.rs`，每文件 ≤ 200 行）**
   - 逻辑 Root 持有每代固定 `process_id`、cwd、Worktree、累计 `turns`、最新 `permission_mode` 与内部状态 `Running | IdleForTurn | Draining`；`IdleForTurn` 对外映射既有 `WAITING_INPUT`，释放 OS Child、暂停 `ExecClock`、撤销旧 `LOCKBAY_PROC_TOKEN`，下轮按 Goal 串行重签新令牌启动（忙时明确 `409 Conflict`），正常回合不消耗交接代数；明确主动完结、取消、Root 自回收与无句柄时的活跃计数与 GC 语义（D1、P1-1）。
   - 每轮执行分配单调 `exec_seq` 隔离迟到监控回调；**先启动并发有界 stdout/stderr 排水线程，再限时写入首条/后续输入**（不持全局锁阻塞，正确处理断管与启动回滚）；`exit_merge.rs` 合并真实退出码、协议终帧、`stderr` 与取消标记（stdout EOF 不代替 exit）；短命子进程存在未答 `ask` 时暂缓回收，不支持的投递直接返回错误且不先写成功事件；`Reviewer` 无 `verdict` 绝不等同 `PASS`（P1-2）。

3. **统一白名单脱敏、流式 Delta 缓冲与真实用量幂等（`K/redaction.rs`、`K/transcript/*`、`K/budget_tracker.rs`）**
   - 所有 stdout/stderr/Transcript/Terminal/Log/Review 输出统一先过 `redaction.rs` 白名单投影与跨块秘密脱敏（覆盖 `Bearer`/`lbp_`/票据/路径/ANSI/OSC）；保留原 Terminal 通道快照含进程 ID 的既有契约测试（`agent_os_batch_1c.rs:519-535`），禁止暴露原始未脱敏切换（P0-5）。
   - `transcript/{claude,codex,gemini}.rs` 按版本锁定三家首轮/续接/终帧/错误 fixture；每执行实例持有有界 delta 缓冲，按字节/时间窗口/block 结束/异常退出刷盘并与终态完整消息去重（P1-10）。
   - `budget_tracker.rs` 按 Provider 版本区分增量/累计/缓存子集（Claude `/message/usage` + `result.total_cost_usd`、Codex `turn.completed.usage`、Gemini `result.stats`），使用稳定命名空间幂等键将 Token 与费用合并至同一 `admit/settle` 请求；明确 USD minor 十进制舍入与小额累计，未知费用保持 `missing`，结算缺口显式可见并阻断超预算续跑，绝不伪造费用或 `context_pct`（P1-3）。

4. **独立会话存储、关联新 Goal 恢复、私有日志与分页契约（`S/agent_sessions.rs`、`S/transcript_page.rs`、`K/resume.rs`、`K/process_log.rs`、`D/transcript_replay.rs`）**
   - `S/agent_sessions.rs` 新增独立 STRICT 表 `agent_session_meta`（存 `goal_id`/`process_id`/`source_goal_id`/`provider_session_id`/`failure_reason`/`confirmed_seq`/`idempotency_key`/`resumable`），不触碰既有 `goals`/`processes` 显式列序，保证 `S/worktree_snapshot.rs` 只读快照零破坏（P1-9）。
   - `K/resume.rs` + `D/goals.rs` 落地 `POST /api/workspaces/{ws_id}/goals/{goal_id}/resume`（D4 / P0-4），返回关联新 `GoalView`，处理幂等键、404/409、预算/权限复验、延迟打开工作区与启动回滚。
   - `K/process_log.rs` 将日志写入 `<data_dir>/process-logs/` 私有受限目录（校验 DB 归属、拒软链接/重解析点、原子替换、单文件/Goal/全局总量/TTL/磁盘满策略），`log` 与 `review` 一致回退（`review` 保持去 ANSI 与换行归一）；同时在 `R/manual/hub.rs` 回收已结束且无人订阅的 `proc-*` 通道（不动手动槽位），彻底消除 >128 进程通道耗尽（P0-5、P1-6）。
   - `S/transcript_page.rs` + `D/transcript.rs` + `D/transcript_replay.rs` 保持正向 `after_seq` 兼容，新增排他 `tail=true` 与 `before_seq` 分页（与 `after_seq` 互斥，SQL 逆取后升序，限条数与总字节）；WS 握手先订阅再按固定高水位分批补齐，保留 `MAX(seq)+1` 连续性与 `D/transcript.rs:244-245` 乱序回归测试（P1-4）。

5. **独立 Provider 诊断端点与生产默认冷启动工作区（`K/provider_probe.rs`、`D/secondary/settings.rs`、`D/main.rs`、`R/registry.rs`）**
   - 保持 `GET /api/diagnostics` 响应字段 100% 不变（护旧前端 `.strict()`）；新增受保护独立端点 `GET /api/diagnostics/providers`（`no-store`，仅对已信任可执行路径按需有界探测 + TTL 缓存，返回固定脱敏枚举：版本、可用性、支持模式、能力矩阵摘要、脱敏错误与不支持原因，绝不在 15s 轮询触发）（P1-5）。
   - 生产无显式 `--workspace` 时 `lockbayd` 改为「恢复上次有效工作区，否则无工作区空启动」，不再强行对 `.` 创建 `.harness/workspace.lock`，同时完整保留 CLI 显式 `--workspace` 行为（P1-8）。

**Batch 5A 验收门槛**：
- 离线单测/集成测试覆盖：三家能力矩阵 fail-closed（含真实只读文件未变与降权重建）、Windows 真实子程序 argv/stdin 回显（空格/中文/尾反斜杠/长文本/换行/拒注入）、`lockbay-cli kernel` 零读 `daemon.token`、跨块假密钥零泄漏、双模式逻辑 Root 多轮+迟到回调+未答 ask、用量幂等/重放/币种不匹配/USD 舍入、分页边界/高水位追赶/乱序测试、>128 进程通道回收与重启回看、关联新 Goal 恢复幂等与回滚、只读 cwd 冷启动、旧前端 `.strict()` 解析新 `/api/diagnostics` 兼容测试；
- 真实 CLI 逐家验收报告（Claude / Codex / Gemini 逐项标注版本、OS、`已验证` 或 `未验证/阻塞原因`，绝不以“至少 1–3 款”含糊过关）。

---

### Batch 5B（Desktop & Shell）：跨工作区停机契约、Tauri v2 薄壳闭环与 Windows 真机打包烟测

**核心交付与问题闭环**：关闭 **P0-3 / P0-6** 与 **P1-7 / P1-8 / P2-4**，落实 **D2**。

1. **后端统一跨工作区停机契约（`D/shutdown.rs`、`K/shutdown.rs`，每文件 ≤ 200 行）**
   - 新增受保护桌面端点 `POST /api/agent-os/shutdown-active`（Bearer + `X-Lockbay-Client: desktop-ui` + 父 PID 校验 + `no-store`，注册至 `D/schemas.rs` 与 `D/personal.rs`）：封锁新建/派生/交接/恢复 → 排空 `SpawningSet` → 取消回收全量活跃 Goal/子进程/令牌/asks → 停手动与调度槽位 → 复核剩余，返回逐工作区 `{ stopped_goals, stopped_slots, failed, remaining }` 与 `can_exit`（幂等可重试）。
   - 新增受管 daemon 的私有关闭信号入口（仅接受由本壳拉起并匹配父 PID/私有握手凭据的优雅停机请求），让 `App::shutdown` 完整回收而不依赖父进程先死（P0-6）。

2. **Tauri v2 薄壳归属握手、非阻塞引导、单实例与退出闭环（`T/lib.rs`、`T/daemon_bootstrap.rs`、`src-tauri/tests/bootstrap.rs`、`xtask/src/shell.rs`）**
   - 先通过 `#[cfg(test)] #[path = "../tests/bootstrap.rs"]` 释放 `T/daemon_bootstrap.rs` 57 行测试空间（保持 `src-tauri/src/` 3 文件白名单与 ≤ 250 物理行）。
   - `T/lib.rs` 启动最早期注册 `tauri-plugin-single-instance`（D2）：第二实例仅聚焦主窗并丢弃二次 `argv`/`cwd`；`xtask/src/shell.rs:9` 精确放行 `tauri-plugin-single-instance` 并加拒绝任意其他依赖的单元测试；**保留 `com.agentharness.desktop`**（P1-7）。
   - `T/daemon_bootstrap.rs` 生产默认优先自启 `lockbayd` 并传 `--host 127.0.0.1 --port 18420 --ephemeral-parent-pid <std::process::id()>`（不传不可写 cwd），同步透传 `expected_parent_pid`；实现定界、限字节、防拆包、不先发 Bearer 的私有归属握手，严格分离「自启 / 可信外部复用 / 端口冲突」，重连/实例更替清除旧内存凭据（P0-3）。
   - `.setup()` 彻底移除 5s 同步等待，全部转为异步后台引导，避免命中 `/api/health` 10s Git 探活拖慢首帧（P1-8）。
   - 托盘 `quit` 改为向主窗口派发统一关闭确认事件（与窗口关闭按钮共用确认与停止流程，不直调 `app_handle.exit(0)`）；`RunEvent::Exit` 仅对本壳持有的受管 `SidecarGuard.child` 发私有关闭信号、异步等确认并超时兜底强杀，绝不碰外部复用 daemon（P0-6）。

3. **前端关闭协调层与 Windows 实包烟测（`F/hooks/shutdownCoordinator.ts`、`F/hooks/useLockbayState.ts`、`scripts/smoke_desktop_bundle.py`）**
   - 抽离 `shutdownCoordinator.ts`（≤ 120 行）对接 `POST /api/agent-os/shutdown-active`；停止失败时保留窗口展示逐工作区失败项、允许重试或触发独立显式强退（保留 `useCloseGuard.test.ts` 原有低层测试并在上层补测）。
   - 复用 `.github/workflows/release.yml` 打包链路新增 `scripts/smoke_desktop_bundle.py`（≤ 200 行，标准库）：在隔离数据目录与专属进程树中分别验证 `--no-bundle` 与安装后程序（按包名 `lockbay-desktop` 定位实际二进制，端口忙则中止该用例、绝不按进程名全杀），覆盖：只读 cwd 冷启首帧 + WebView 鉴权成功、二次启动聚焦原窗、隐藏保活、托盘退出确认、自然退出、强停失败留窗、外部复用不被误杀、异常父死看门狗回收及 Windows Job 附加失败/快速派生零孤儿（P0-6、P2-4）。

**Batch 5B 验收门槛**：
- 离线门禁：`cargo xtask arch`、`cargo test --manifest-path src-tauri/Cargo.toml --locked`（前置备齐真实或占位 externalBin）、`python scripts/verify.py`、`pnpm --dir frontend run check:unused` 全绿；假服务同指纹/错 PID/旧令牌/拆包/超时/早退/重载测试断言未验证服务**从未收到 Bearer**；
- 真机打包验收：Windows 下执行 `cargo xtask stage-binaries --release` + `tauri build` + `python scripts/smoke_desktop_bundle.py` 全项绿灯（当前实况：因独立构建目录下 `stage-binaries` 固定读取 `target/<profile>`，本轮以等价 `cargo build --release --bin lockbayd --bin lockbay` + 复制至 `src-tauri/binaries/` 完成 staging；`--mode no-bundle` 5/5 通过，已离线产出 MSI/NSIS 安装包，本机非管理员会话静默安装尝试失败（无残留），`--mode installed` 未运行）。

---

### Batch 5C（Frontend & UX）：端到端交互收口与旧版静态槽位降噪

**核心交付与问题闭环**：只消费 5A/5B 已冻结契约，关闭 **P2-1 / P2-2** 与 **P1-4 / P1-5 / P1-6** 前端侧体验。

1. **长会话有界分页与关联恢复体验（`F/hooks/useResidentTranscript.ts`、`F/hooks/useGoalSession.ts`、`F/hooks/goalSessionHelpers.ts`、`F/components/ChatTimeline.tsx`、`ChatTurnItem.tsx`、`ChatStatusRow.tsx`）**
   - `useResidentTranscript` 首屏改用 `tail=true&limit=200`，独立维护首尾游标与有界 DOM 窗口，提供「加载更早历史（`before_seq`）」且**历史回填不触发自动滚底**，首屏失败自动退避重试并与 WS 实时流无跳读合并（P1-4）。
   - `ChatTurnItem` 拆分 `ChatStatusRow.tsx`（含 JSX）与纯格式化函数，渲染 `process_stderr` 安全摘要折叠条；对 `can_resume = true` 的已失败 Goal 展示「基于当前会话创建恢复 Goal」按钮（明确提示是否恢复文件变更），点击后切换至返回的新关联 Goal（P0-4、P0-5）。
   - Settings「守护进程与诊断」分组按需手动点击/切入标签时请求 `GET /api/diagnostics/providers` 展示三家 CLI 版本与能力矩阵支持状态，零 15s 轮询开销（P1-5）。

2. **旧版 `agent-1..4` 槽位降噪与安全焦点跟随（`F/components/WorkspaceSidebar.tsx`、`LegacySlotsSection.tsx`、`Toolbar.tsx`、`WorkbenchToolbar.tsx`、`WorkbenchStage.tsx`、`F/hooks/useAttachedProcessCli.ts`）**
   - `WorkspaceSidebar` 保留工作区标题、切换、忙态、审批与搜索；将固定 4 槽位树与 `TaskBoard` 收入 `LegacySlotsSection.tsx`（默认折叠，尊重已持久化偏好），同步在 `Toolbar`/`WorkbenchToolbar` 收拢 `RunControlGroup`（P2-1）。
   - `WorkbenchStage` 向 `useAttachedProcessCli` 传入 `stageMode`：仅在首次进入 CLI/Split 或同一 Goal 的 Root 切代时跟随 `root_process_id`，**不抢夺用户手动选中的槽位，也不重新附着刚被解除的进程**；确保 `phase3ReviewRegressions.test.tsx` 与 `phase4dMatrix.test.tsx` 零回归（P2-1）。

3. **Agent OS 进程 CLI 交互与 Design Mode 安全预填（`F/hooks/useAgentTerminal.ts`、`F/components/TerminalPane.tsx`、`ProcessCliBar.tsx`、`F/components/DesignSelectionCard.tsx`、`F/hooks/useWorkbenchControllers.ts`）**
   - 当终端面板附着 `proc-*` 时，`useAgentTerminal` 同时禁用 xterm 键盘输入与外部 writer（保留鼠标选区复制），通过 `ProcessCliBar.tsx` 复用 `useProcessTree.messageProcess` 提供明确单进程纠偏输入栏，并按 5A 契约标注当前进程是否可投递；进程回看接入 Process Inspector，保留旧 `services/manualReview.ts` 服务 v1 槽位（P2-2）。
   - `DesignSelectionCard` 新增「发送到新 Goal 草稿」路径：仅向草稿预填用户可见、脱敏文本且保留已有草稿内容，**绝不向 `CreateGoalRequest` 注入未定义字段**；保留旧 `TaskFormModal` 兼容入口（P2-2）。
   - `CloseConfirmModal` 展示跨工作区活跃 Goal/进程计数与停止失败重试明细，统一走 5B 的 `shutdownCoordinator`（P0-6）。

**Batch 5C 验收门槛**：
- 离线门禁：`python scripts/verify.py`、`pnpm --dir frontend run check:unused`（`knip = 0`）、`node scripts/check_ts_budgets.mjs`、`cargo xtask arch` 全绿；
- 自动化回归：既有 `phase3ReviewRegressions`、`phase4cSettings`、`phase4dMatrix` 零回归；新增覆盖长会话分页+回填不滚底、跨代焦点不抢手动选择、`proc-*` 双路禁输+纠偏栏、关联恢复新 Goal 切换、Design Mode 文本预填、关闭确认失败留窗与重试、旧前端 × 新后端契约双向样例测试；
- 端到端真机闭环：在 Windows 实包中跑通「打开仓库 → 三家逐一创建 Goal & 多轮续聊 → Split 观察进程与单进程纠偏 → 关闭/重启桌面 → 关联恢复中断 Goal → 退出零残留」。

---

## 五、冻结契约增量与 `no-store` 注册总表

所有新增/扩展端点均在对应批次由 `schemars`（`D/schemas.rs`）与前端 Zod 双向样例锁定，并显式注册至 `D/personal.rs` `cache_policy`（成功及全部错误响应统一带 `Cache-Control: no-store`）：

| 批次 | 端点 / 契约 | 鉴权与护栏 | `no-store` | 向后兼容性 |
| :---: | :--- | :--- | :---: | :--- |
| **5A** | `GET /api/workspaces/{ws_id}/goals/{goal_id}/transcript` | Desktop Bearer；新增 `tail=true` / `before_seq`（与 `after_seq` 互斥）+ 字节/条数上限 | 是（补齐） | 100% 兼容旧 `after_seq` 与数组返回 |
| **5A** | `POST /api/workspaces/{ws_id}/goals/{goal_id}/resume` | Desktop Bearer + 幂等键 + 来源/预算/权限复验 | 是 | 新增，返回关联新 `GoalView`（201） |
| **5A** | `GET /api/diagnostics/providers` | Desktop Bearer；独立于 `/api/diagnostics`，按需探测 + TTL 缓存 | 是 | 新增，旧 `/api/diagnostics` 一字不动 |
| **5A** | `AgentOsPresetView` / `GoalView` / `status.event` | 仅增只读元数据（`default_cli_model`、`can_resume`、`resume_reason`、`source_goal_id`；`status.event` 新增 `process_stderr`/`turn_completed`） | 按路由 | 保留既有字段与 `TranscriptKind` 枚举 |
| **5B** | `POST /api/agent-os/shutdown-active` | Desktop Bearer + `X-Lockbay-Client: desktop-ui` + 父 PID 校验 | 是 | 新增，统一跨工作区停止响应 |
| **5B** | Tauri ↔ `lockbayd` 私有归属握手与受管优雅停机信号 | 仅本机回环 + 私有目录挑战/父 PID 绑定，绝不先发 Bearer | N/A | 仅薄壳与受管 daemon 内部使用 |

---

## 六、审核意见闭环追踪矩阵（6 P0 / 10 P1 / 4 P2 · 100% 覆盖）

| 审核编号 | 主题 | 落地位置与闭环要点 |
| :---: | :--- | :--- |
| **P0-1** | 只读/审批真实边界 | §0 D3 + §3 P0-1 + Batch 5A（能力矩阵 fail-closed、`policy.rs` 下限、受限派生禁任意 `custom_cmd`、降权下次生效、真文件验收） |
| **P0-2** | Windows 包装/CLI 查找/令牌边界 | §3 P0-2 + Batch 5A（原生优先、受限批处理禁二次转义与 argv 拼内容、同包规范路径+副本 PATH、`lockbay-cli` 先分派 `Kernel`） |
| **P0-3** | 健康指纹归属证明 | §3 P0-3 + Batch 5B（自启/可信复用/冲突三态、不先发 Bearer 私有握手、重连清凭据、假服务负测） |
| **P0-4** | 终态不可逆恢复 | §0 D4 + §3 P0-4 + Batch 5A/5C（保留终态不可逆、关联新 Goal、幂等键与原因过滤、禁执行库/Transcript 历史命令） |
| **P0-5** | 全通道脱敏与私有日志根 | §3 P0-5 + Batch 5A（入通道前白名单投影+跨块脱敏、`stderr` 摘要化、私有 `<data_dir>/process-logs/` 与归属校验、禁原输出切换） |
| **P0-6** | 统一退出与零孤儿 | §3 P0-6 + Batch 5B/5C（托盘/窗口共用确认、`POST /api/agent-os/shutdown-active`、受管优雅停机、不误杀外部复用、Job 失败测试） |
| **P1-1** | 双模式逻辑会话所有者 | §0 D1 + Batch 5A（逻辑 Root 与每轮 OS 执行分离、`IdleForTurn -> WAITING_INPUT`、轮次序号、正常回合不耗交接代数） |
| **P1-2** | 输入闭环与管道阻塞 | Batch 5A（先并发排水再限时写、统一编码排队、EOF 不代 exit、短命子进程未答 ask 暂缓回收、Reviewer 无 verdict 不通过） |
| **P1-3** | 用量幂等与预算失效 | Batch 5A（按版本区分增量/累计/缓存子集、稳定命名空间幂等键、USD minor 舍入、缺口阻断续跑、不伪造费用/`context_pct`） |
| **P1-4** | Transcript 分页契约 | Batch 5A + §5 + Batch 5C（5A 先落地 `tail=true`/`before_seq`、WS 高水位分批追赶、保留 `MAX(seq)+1` 与乱序测试、5C 回填不滚底） |
| **P1-5** | Diagnostics 不破 `.strict()` | Batch 5A + §5 + Batch 5C（原 `/api/diagnostics` 不动，新增受保护 `GET /api/diagnostics/providers` 按需缓存探测 + 反向兼容测试） |
| **P1-6** | 日志保留与 >128 通道回收 | Batch 5A（私有独立保留目录、`log`/`review` 一致回退、总量/TTL/磁盘满策略、回收已结束无订阅 `proc-*` 通道） |
| **P1-7** | Identifier 暂保留 | §0 D2 + §2 + Batch 5B（本阶段保留 `com.agentharness.desktop`，不提前加拒绝旧标识门禁） |
| **P1-8** | 打包冷启动默认目录 | Batch 5A + Batch 5B（无 `--workspace` 时恢复上次有效工作区或空启动，不污染只读 cwd；去掉 setup 5s 同步探活） |
| **P1-9** | Store 迁移与高压预算 | §4 高压矩阵 + Batch 5A（独立 `agent_session_meta` 表保 `worktree_snapshot` 兼容；独立 impl 与参数结构守 5 公开函数/250 行） |
| **P1-10** | 三家真实协议与脚本分派 | Batch 5A（展示名/slug/推理档位解耦、跨供应商重置继承、`trusted_custom_script` 分离保 1c 回归、delta 缓冲去重、逐家标明验真） |
| **P2-1** | 手动入口与焦点跟随 | §1.3 + Batch 5C（保留工作区头部、折叠槽位/队列尊重偏好、同步收敛 Toolbar、仅首次/同 Goal 切代跟随 `root_process_id`） |
| **P2-2** | 终端双路禁输与批注预填 | Batch 5C（`useAgentTerminal` 键盘+writer 双路对 `proc-*` 禁用留复制、接 Inspector 留 v1、Design Mode 仅预填脱敏文本不偷塞字段） |
| **P2-3** | 实测口径纠偏 | §1 顶部声明与各表（准确标注 1.100.0、最多 4 次替换共 5 代、静态核实 vs 真机待验、不虚报测试数） |
| **P2-4** | 复用发布链路与烟测边界 | Batch 5B（复用 `release.yml`、按 `lockbay-desktop` 区分产物、隔离目录专属树不按名全杀、分开验各类退出与首帧鉴权） |
