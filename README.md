# Agent Harness

本地多 CLI Agent 并行隔离与真终端编排桌面工作台（Tauri v2 + React 19 / CodeMirror 6 / xterm.js + Python 3.12 FastAPI / aiosqlite WAL / `git worktree`）。

## 环境要求

- Python `3.12+` 与 [`uv`](https://docs.astral.sh/uv/)
- Node.js `22+` 与 `pnpm 12.6.0`
- Git `2.38+`
- Rust `1.100.0`（版本及组件由 `rust-toolchain.toml` 锁定；纯 Python `--web-only` 不需要 Rust）

## 快速启动

```bash
uv sync --project backend --dev
pnpm --dir frontend install

# Tauri 桌面开发模式
uv run --project backend python scripts/dev.py

# 纯浏览器模式（无需 Rust）
uv run --project backend python scripts/dev.py --web-only

# 实验性 Rust 后端：支持工作区、受控文件、Worktree、任务看板与日志、本机目录与预览环境探测
uv run --project backend python scripts/dev.py --web-only --rust-backend
```

服务启动后可运行 `cargo run --locked --bin lockbay -- health` 或 `workspaces` 查看 JSON；自定义端口可传 `--api-url http://127.0.0.1:端口`。实验守护进程只在同时指定 `--allow-dev-origin --compat-no-auth` 时监听。Windows ConPTY 与 Linux POSIX PTY 均支持手动终端和自动任务编排：1–4 个槽位按依赖原子领取任务，任务可审批、取消、执行验收命令并按配置单轮修复。失败或取消后，已登记的 Worktree 留待检查或重试；未登记的创建会回滚。预览会话与设计批注仍需 Python 后端。其他 Unix 平台未接入完整进程树回收，Rust 不会启动子终端。

Rust 的 `shell` 预设在提交前本地编辑输入；无法重建的编辑控制序列不会执行，复杂 shell 展开及网络工具可能比 Python 多请求一次审批。命令策略不是操作系统沙箱，只在可信工作区启动自定义命令或 CLI。

## 质量门禁与打包

所有架构分层、代码体量（`<= 250` 行、`<= 5` 参数、`<= 5` 公开方法）、路由鉴权、前后端枚举对齐、静态类型与单测由一键门禁自动强制校验：

```bash
uv run --project backend python scripts/verify.py
```

Rust 迁移期间，根 Cargo Workspace 管理 `crates/`（core、store、runtime、daemon/CLI）和 `xtask`；`src-tauri/` 保留独立锁文件与薄壳门禁。`cargo xtask tier1` 运行快速检查，`cargo xtask tier2` 运行上述完整门禁。`cargo xtask tools` 显示可选工具的安装状态；未安装不算通过，缺少 `cargo-nextest` 时定向测试回退到 `cargo test`。

桌面生产构建（先打 Python Sidecar，再在仓库根目录执行 Tauri 构建）：

```bash
uv run --project backend --no-dev --group packaging python scripts/build_sidecar.py
# POSIX
./frontend/node_modules/.bin/tauri build
# Windows PowerShell
.\frontend\node_modules\.bin\tauri.cmd build
```

## 外部 CLI Hook 接入

内置预设启动子进程时会注入 `HARNESS_API_URL`（默认 `http://127.0.0.1:18420`）、`HARNESS_CLIENT_HEADER=cli-hook`、`HARNESS_WORKSPACE_ID`、`HARNESS_AGENT_ID`：

```bash
curl -sS -X POST "${HARNESS_API_URL:-http://127.0.0.1:18420}/api/policy/check" \
  -H "Content-Type: application/json" \
  -H "X-Harness-Client: cli-hook" \
  -d '{"workspace_id":"'"${HARNESS_WORKSPACE_ID:-}"'","agent_id":"'"${HARNESS_AGENT_ID:-agent-1}"'","task_id":null,"command":"git push origin HEAD","cwd":"'"$(pwd)"'"}'
```
