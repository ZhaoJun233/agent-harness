# Agent Harness

本地多 CLI Agent 并行隔离与真终端编排桌面工作台（Tauri v2 + React 19 / CodeMirror 6 / xterm.js + Python 3.12 FastAPI / aiosqlite WAL / `git worktree`）。

## 环境要求

- Python `3.12+` 与 [`uv`](https://docs.astral.sh/uv/)
- Node.js `22+` 与 `pnpm 12.6.0`
- Git `2.38+`
- Rust 工具链（仅桌面壳开发与打包需要；`--web-only` 纯浏览器模式不需要）

## 快速启动

```bash
uv sync --project backend --dev
pnpm --dir frontend install

# Tauri 桌面开发模式
uv run --project backend python scripts/dev.py

# 纯浏览器模式（无需 Rust）
uv run --project backend python scripts/dev.py --web-only
```

## 质量门禁与打包

所有架构分层、代码体量（`<= 250` 行、`<= 5` 参数、`<= 5` 公开方法）、路由鉴权、前后端枚举对齐、静态类型与单测由一键门禁自动强制校验：

```bash
uv run --project backend python scripts/verify.py
```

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
