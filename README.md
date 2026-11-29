# Agent Harness — 本地多 Agent 并行隔离与真终端编排工作台

![Tauri v2](https://img.shields.io/badge/Tauri-v2-24C8DB?logo=tauri&logoColor=white)
![React 19](https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=black)
![TypeScript](https://img.shields.io/badge/TypeScript-Strict-3178C6?logo=typescript&logoColor=white)
![Tailwind CSS v4](https://img.shields.io/badge/Tailwind_CSS-v4-06B6D4?logo=tailwindcss&logoColor=white)
![Python 3.12+](https://img.shields.io/badge/Python-3.12%2B-3776AB?logo=python&logoColor=white)
![FastAPI](https://img.shields.io/badge/FastAPI-0.115%2B-009688?logo=fastapi&logoColor=white)
![SQLite WAL](https://img.shields.io/badge/SQLite-WAL-003B57?logo=sqlite&logoColor=white)

基于 **Tauri v2（零业务 Rust）+ React 19 (`xterm.js`) + Python 3.12 (`FastAPI` + `aiosqlite` WAL + `git worktree`)** 构建的本地多 CLI Agent 协作编排工作台。支持 `1~4` 个真终端分屏各自在独立 Git Worktree 隔离舱中并行执行任务、秒级嫁接 `node_modules` / `.env*`、自动验收与 1 轮带错自修、高危操作弹窗审批以及结构化红绿 Diff 审查合并。

## 1. 项目文档

| 文档 | 链接 | 核心内容 |
| :--- | :--- | :--- |
| **业务文档** | [docs/specs/BUSINESS.md](./docs/specs/BUSINESS.md) | 产品定位、用户角色、工作区热切、任务 DAG 状态机、隔离合并与安全审批业务规则 |
| **架构文档** | [docs/specs/ARCHITECTURE.md](./docs/specs/ARCHITECTURE.md) | 运行拓扑、桌面外壳与前后端四层单向依赖、模块清单、持久化布局与并发安全不变量 |
| **接口文档** | [docs/specs/API.md](./docs/specs/API.md) | 33 个 HTTP REST 端点、2 条 WebSocket 通道、三档鉴权、错误码与 CLI Hook 协议 |
| **运维文档** | [docs/operations/OPERATIONS.md](./docs/operations/OPERATIONS.md) | 环境安装、三模启动、全栈门禁、Sidecar/Tauri 打包、GitHub Actions CI/Release 与排障 Runbook |
| **技术规格总览** | [docs/specs/SPEC.md](./docs/specs/SPEC.md) | 系统分层、前后端 1:1 契约摘要与核心子系统总览 |
| **工程编码规范** | [docs/specs/CLEAN_CODE.md](./docs/specs/CLEAN_CODE.md) | 零耦合结构约束（`<= 250` 行、`<= 5` 参数、`<= 5` 公开方法）与精简注释规则 |
| **文档中心索引** | [docs/README.md](./docs/README.md) | `docs/` 全量项目文档目录导航 |

## 2. 环境要求

- **Python**：`3.12+` 与包管理器 [`uv`](https://docs.astral.sh/uv/)
- **Node.js**：`22+` 与 `pnpm 12.6.0`（`>=12`）
- **Git**：`2.38+`（需支持 `git worktree`）
- **Rust 工具链**（可选）：`rustup` / `cargo`（仅启动 Tauri 桌面壳或打包安装包时需要；纯浏览器模式无需安装 Rust）
- **本地 CLI 工具**（按需安装）：`claude`、`codex`、`gemini` 或系统默认 `Shell`（启动后顶栏自动绿灯体检）

## 3. 开发秒开（Tauri 桌面开发模式）

安装前后端依赖后，一键拉起后端、前端与桌面窗口：

```bash
cd backend && uv sync --dev
cd ../frontend && pnpm install
cd ..
uv run --project backend python scripts/verify.py
uv run --project backend python scripts/dev.py
```

> `scripts/dev.py` 会自动注入 `~/.cargo/bin`、生成开发态 Sidecar 占位文件、并行拉起 `127.0.0.1:18420` 后端与前端开发服务，并在退出时清理全部子进程。

## 4. 纯浏览器模式（无需 Rust 环境）

若本机未安装 Rust，可直接通过本地浏览器使用完整工作台功能（推荐一键启动或分终端启动）：

```bash
# 方式 A：一键并行拉起前后端（不启动 Tauri 桌面壳）
uv run --project backend python scripts/dev.py --web-only
# 自定义后端端口（前端和 CLI Hook 会使用同一端口）
uv run --project backend python scripts/dev.py --web-only --port 18421

# 方式 B：分终端启动
# 终端 1（仓库根目录）：启动 Python 编排后端（显式开启 5173 开发来源与 API 文档）
uv run --project backend python backend/main.py --allow-dev-origin --port 18420

# 终端 2：启动 React 前端界面（访问 http://127.0.0.1:5173）
cd frontend && pnpm dev
```

## 5. 一键质量门禁与桌面端打包

每次改动后运行统一架构与测试门禁（自动按当前已就绪目录执行 AST 行数/方法数扫描、`ruff`、`pyright`、`pytest`、`tsc`、`biome` 与 `cargo check`）：

```bash
uv run --project backend python scripts/verify.py
```

远端 GitHub Actions CI（[ci.yml](./.github/workflows/ci.yml)）在每次推送 `main` 或发起 PR 时于 Ubuntu 与 Windows 双平台自动运行上述全量门禁；推送 `v*` 标签或手动触发 [release.yml](./.github/workflows/release.yml) 将自动构建 Sidecar 与各平台安装包并生成 Draft Release。

打包独立桌面安装程序（先用 PyInstaller 构建单文件 Python Sidecar，再在**仓库根目录**执行 Tauri 打包）：

```bash
uv run --project backend --no-dev --group packaging python scripts/build_sidecar.py
# POSIX / Git Bash
./frontend/node_modules/.bin/tauri build
# Windows PowerShell
.\frontend\node_modules\.bin\tauri.cmd build
```

## 6. 外部 CLI Hook 安全网关配置说明

除内置终端行级拦截外，外部 CLI（如 Claude Code `PreToolUse` Hook 或自定义包装脚本）可在执行 Shell 命令前调用本地审批网关。内置预设启动的进程从 `HARNESS_API_URL` 取得实际服务地址；默认地址为 `http://127.0.0.1:18420`。

- **必传请求头**：`X-Harness-Client: cli-hook` 与 `Content-Type: application/json`（内置预设拉起子进程时会自动注入相关环境变量）
- **请求示例**：
  ```bash
  curl -sS -X POST "${HARNESS_API_URL:-http://127.0.0.1:18420}/api/policy/check" \
    -H "Content-Type: application/json" \
    -H "X-Harness-Client: cli-hook" \
    -d '{
      "agent_id": "agent-1",
      "task_id": null,
      "command": "git push origin HEAD",
      "cwd": "/path/to/repo/.harness/worktrees/agent-1"
    }'
  ```
- **判定行为**：
  - 隔离舱内常规读写删改直接返回 `{"risk_level": "SAFE", "allowed": true, "reason": "..."}`，零打扰放行；
  - 越界路径、`git push` 或敏感外网传输会自动挂起 HTTP 请求并在工作台弹出审批框（若 CLI 进程中断或断开连接，挂起审批将自动撤销）；
  - 系统级破坏命令直接返回 `{"risk_level": "BLOCKED", "allowed": false, "reason": "..."}` 拒绝执行。
