# Lockbay

本地多 CLI Agent 并行隔离与真终端编排桌面工作台（纯 Rust 常驻守护进程 `lockbayd` + `lockbay` CLI + Tauri v2 薄壳 + React 19 / CodeMirror 6 / xterm.js + SQLite WAL / `git worktree`）。

## 环境要求

- Rust `1.100.0`（版本及 `clippy` / `rustfmt` 组件由 [rust-toolchain.toml](./rust-toolchain.toml) 锁定）
- Node.js `22.12+` 与 `pnpm 12.6.0`
- Git `2.38+`
- Python `3.12+`（仅用于执行 `scripts/dev.py` 与 `scripts/verify.py`，只依赖标准库）

## 快速启动

```bash
pnpm --dir frontend install

# Tauri 桌面开发模式（自动编译并拉起纯 Rust lockbayd）
python scripts/dev.py

# 纯浏览器模式（自动完成开发态控制面 Bearer Token 内存注入）
python scripts/dev.py --web-only
```

守护进程默认监听 `127.0.0.1:18420`，启用控制面 Bearer Token（`~/.lockbay/daemon.token`，权限 `0600` / Win32 仅当前用户 ACL）、WebSocket 短时单次票据（`POST /api/auth/ws-ticket`）与 `~/.lockbay/daemon.lock` 单实例锁。

Windows ConPTY 与 Linux POSIX PTY 均支持手动终端和自动任务编排（1–4 个槽位按依赖原子领取任务、审批、验收与按配置单轮自动修复）、受控文件乐观锁编辑、本机回环预览反向代理及按需 CDP 截图捕获。`shell` 预设在提交前本地编辑输入，命令策略不是操作系统沙箱，仅在可信工作区启动自定义命令或 CLI。

## 质量门禁与打包

根 Cargo Workspace 管理 `crates/`（`lockbay-core` → `lockbay-store` → `lockbay-runtime` → `lockbay-daemon` / `lockbay-cli` 四层单向依赖）与 `xtask`；`src-tauri/` 保持独立锁文件与薄壳门禁。

```bash
cargo install cargo-machete --version 0.10.1 --locked

# 快速内循环门禁（含 pnpm 锁定的 ast-grep 规则测试与扫描）
cargo xtask tier1

# 完整全仓门禁（强制执行 ast-grep、cargo machete、knip，CI 另安装 cargo-deny）
cargo xtask tier2
# 或直接执行脚本入口（仓库默认验收命令）
uv run --project backend python scripts/verify.py
# 也可在已配好标准 Python 3.12 环境时直接执行
python scripts/verify.py
```

桌面生产构建（先编译并放置原生 `lockbayd` 与 `lockbay` 二进制，再执行 Tauri 打包）：

```bash
cargo xtask stage-binaries --release
# POSIX
./frontend/node_modules/.bin/tauri build
# Windows PowerShell
.\frontend\node_modules\.bin\tauri.cmd build
```

## `lockbay` CLI 与外部 Hook 接入

服务启动后可直接查询守护进程状态（自动读取 `~/.lockbay/daemon.token` 或 `LOCKBAY_TOKEN`）：

```bash
cargo run --locked --bin lockbay -- health
cargo run --locked --bin lockbay -- workspaces
cargo run --locked --bin lockbay -- discover
```

参见[个人中枢 API](./docs/specs/API.md)、[配置手册](./docs/operations/CONFIGURATION.md)、[形式化模型与可执行契约](./models/CONTRACTS.md)与[历史回放及双轨可见语义验收](./tests/loopback/HISTORY_BEHAVIOR.md)。个人记忆默认关闭，MCP 仅登记，UTC 计划仅预览。缓存依赖后，执行 `cargo test --locked --offline -p lockbay-runtime --test personal_eval -- --nocapture` 可单独运行零云费用 Eval。

## 运维工具与专项回环

- **双库备份与跨目录中断恢复**：`scripts/lockbay_backup.py` 与同目录拆分模块 `scripts/lockbay_restore.py` 支持 `hot` / `cold` / `restore` / `recover`（适配 `python -I -B` 隔离模式），配合 `audit.db` 500ms `busy_timeout` 保障在线热备不丢审计事件；详见[配置手册](./docs/operations/CONFIGURATION.md)。
- **Windows 受管网关与启动器恢复**：`scripts/lockbay_credentials.py`、`scripts/lockbay_gateway.py` 与 `scripts/lockbay_launcher.py` 提供凭据隔离、状态库完整性/结构损坏阻断及轮换崩溃对账恢复。
- **W2 / W3 / P2 契约与双轨可见语义验收**：W2 工作树发布点、W3 最近观测 PID、P2 临时备用屏审批提示与只读回看详见[API 文档](./docs/specs/API.md)；保留 `lockbay-370e` 历史严格/行为差分退出 `1` 原结论，现行可见语义、因果时序与对称补采验收见 `python -B tests/loopback/current_visible_semantics.py`。

内置预设启动子进程时会注入 `LOCKBAY_API_URL`（兼容 `HARNESS_API_URL`，默认 `http://127.0.0.1:18420`）、`LOCKBAY_WORKSPACE_ID`、`LOCKBAY_AGENT_ID`。外部 Hook 需携带控制面 Bearer Token 与 `X-Lockbay-Client: cli-hook`（兼容 `X-Harness-Client`）：

```bash
TOKEN="${LOCKBAY_TOKEN:-$(cat "${LOCKBAY_DATA_DIR:-$HOME/.lockbay}/daemon.token")}"
curl -sS -X POST "${LOCKBAY_API_URL:-http://127.0.0.1:18420}/api/policy/check" \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer ${TOKEN}" \
  -H "X-Lockbay-Client: cli-hook" \
  -d '{"workspace_id":"'"${LOCKBAY_WORKSPACE_ID:-}"'","agent_id":"'"${LOCKBAY_AGENT_ID:-agent-1}"'","task_id":null,"command":"git push origin HEAD","cwd":"'"$(pwd)"'"}'
```
