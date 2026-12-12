# Lockbay

本地多 CLI Agent 并行隔离与真终端编排桌面工作台（纯 Rust 常驻守护进程 `lockbayd` + `lockbay` CLI + Tauri v2 薄壳 + React 19 / CodeMirror 6 / xterm.js + SQLite WAL / `git worktree`）。

## 环境要求

- Rust `1.100.0`（版本及 `clippy` / `rustfmt` 组件由 [rust-toolchain.toml](./rust-toolchain.toml) 锁定）
- Node.js `22+` 与 `pnpm 12.6.0`
- Git `2.38+`
- Python `3.12+`（仅用于执行 `scripts/dev.py` 与 `scripts/verify.py` 编排脚本，零第三方依赖，不再需要 `uv`）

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
# 快速内循环门禁（架构守卫、体量预算、cargo check、lockbay-core 单测、Biome/tsc/TS 预算）
cargo xtask tier1

# 完整全仓门禁（Rust fmt/clippy/test/deny/machete + 前端检查/Vitest/build + src-tauri fmt/check/clippy）
cargo xtask tier2
# 或直接执行脚本入口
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
```

内置预设启动子进程时会注入 `LOCKBAY_API_URL`（兼容 `HARNESS_API_URL`，默认 `http://127.0.0.1:18420`）、`LOCKBAY_WORKSPACE_ID`、`LOCKBAY_AGENT_ID`。外部 Hook 需携带控制面 Bearer Token 与 `X-Lockbay-Client: cli-hook`（兼容 `X-Harness-Client`）：

```bash
TOKEN="${LOCKBAY_TOKEN:-$(cat "${LOCKBAY_DATA_DIR:-$HOME/.lockbay}/daemon.token")}"
curl -sS -X POST "${LOCKBAY_API_URL:-http://127.0.0.1:18420}/api/policy/check" \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer ${TOKEN}" \
  -H "X-Lockbay-Client: cli-hook" \
  -d '{"workspace_id":"'"${LOCKBAY_WORKSPACE_ID:-}"'","agent_id":"'"${LOCKBAY_AGENT_ID:-agent-1}"'","task_id":null,"command":"git push origin HEAD","cwd":"'"$(pwd)"'"}'
```
