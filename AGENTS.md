# AGENTS.md — 零业务 Rust Tauri + React + Python 多 Agent Harness 开发契约

编写任何代码前，必须完整阅读并严格遵守 `docs/specs/SPEC.md`、`docs/specs/CLEAN_CODE.md` 以及 `docs/plans/` 下的 `IMPLEMENTATION_PLAN.md` 与 `FRONTEND_REFACTOR_PLAN.md`（总索引见 `docs/README.md`）。

## 1. 技术栈锁定（严禁擅自更换）
- **桌面外壳 (`src-tauri/`)**：Tauri v2 双模桌面外壳。**零业务 Rust 铁律**：严禁在 `src-tauri/src/` 中编写任何业务逻辑、PTY 终端管理、SQL 查询或文件系统操作；开发态由 `scripts/dev.py` 并行拉起前后端，生产态 `lib.rs` 仅允许使用官方 `tauri-plugin-shell`（`ShellExt`）传入 `--parent-pid` 启动并托管 Python Sidecar。
- **前端界面 (`frontend/`)**：React 19 + TypeScript (Strict) + Tailwind CSS v4 + `@xterm/xterm` + `@xterm/addon-fit` + `zod` + `@biomejs/biome@^2.4.0`（Biome 2.x 锁定，启用 `tailwindDirectives: true` 与 `organizeImports`）。
- **后端大脑 (`backend/`)**：Python 3.12+（`uv` 管理）+ `FastAPI` + `uvicorn` + `aiosqlite` + `pydantic>=2.10` + 跨平台伪终端（POSIX 使用 `ptyprocess`，Windows 使用 `pywinpty`）。
- **版本隔离**：在 Python 中通过 `asyncio.create_subprocess_exec` 调用原生 `git worktree` 命令。
- **严禁引入**：禁止引入 LangChain、CrewAI、SQLAlchemy、Redux 或任何重型 ORM/Agent 框架。

## 2. 分层架构、本地安全与依赖铁律（严禁越界）

### 2.1 跨进程通信唯一通道与防盗连护栏
前端与 Python 后端物理隔离，**唯一允许的通信方式**为本地回环接口：
- HTTP REST：`http://127.0.0.1:18420/api/...`
- WebSocket：`ws://127.0.0.1:18420/ws/...`
- **本地防伪校验**：CORS 仅放行本地开发与 Tauri 白名单 `Origin` 并显式允许 `X-Harness-Client` 头；除公开健康指纹 `GET /api/health`（返回 `app: "agent-harness"`）外，**全部 `GET/POST/DELETE /api/*` 强制校验 `X-Harness-Client` 头**（桌面端为 `"desktop-ui"`，CLI Hook 为 `"cli-hook"`）；WebSocket 强制校验白名单 `Origin` 并严拒 `"null"` 来源。

### 2.2 后端四层单向依赖 (`backend/`)
```text
api/  ──▶  core/  ──▶  db/  ──▶  models/
```
- **分层引用铁律**：允许各上层向下引用共享契约层 `models/`；严禁任何逆向导入（如 `models -> db/core/api`、`db -> core/api`、`core -> api`），严禁跨过核心层的直连（**禁止 `api -> db`**），由 Ruff `banned-api` 与 `test_architecture.py` 自动强检。
- `models/`：纯 Pydantic 不可变数据模型、`StrEnum` 枚举与领域异常（`HarnessError`），零外部副作用。
- `db/`：`aiosqlite` WAL 异步数据库封装（`BlackboardDB`），**严禁**导入 `fastapi` 或 `subprocess`。
- `core/`：核心引擎（`WorkspaceRuntime`、任务看板、编排器、任务执行器、PTY 引擎、Worktree 与环境嫁接、安全策略等），**严禁**导入 `fastapi`（确保核心引擎可脱离 Web 服务独立运行 `pytest`）。
- `api/`：FastAPI 路由、安全校验与 WebSocket 端点，仅负责请求校验与窄接口依赖注入转发，**严禁**导入 `db/`、直接编写 SQL 或直接调用 `os.killpg`。

### 2.3 前端四层单向依赖 (`frontend/src/`)
```text
components/  ──▶  hooks/  ──▶  services/  ──▶  types/
```
- **分层引用铁律**：允许各上层向下引用共享契约层 `types/`；严禁任何逆向导入及跨过 `hooks/` 的直连（**禁止 `components -> services`**）。
- `components/`：纯 UI 组件与 `xterm.js` 容器，**严禁**导入 `services/`、直接调用 `fetch` 或 `new WebSocket()`。
- `hooks/`：状态订阅、关窗二次确认守卫、工作区操作与终端生命周期绑定。
- `services/`：无状态客户端工厂，唯一允许发起 HTTP/WS 请求的目录（自动注入 `X-Harness-Client` 头），所有后端响应必须经过 `Zod` Schema 运行时校验。
- `types/`：与 `backend/models/` 严格 1:1 对齐的 TypeScript 类型、Zod 定义与纯 Diff 解析函数。

## 3. 编码与平台安全硬性规范
- **零耦合与极简注释**：严格执行 `docs/specs/CLEAN_CODE.md` 中的显式依赖注入、窄接口（函数参数**含 `self` 在内 `<= 5`**，受 Ruff `PLR0913` 与 `test_architecture.py` 双重强检）、单文件 `<= 250` 行、单类公开方法 `<= 5` 个及零废话注释准则。
- **全量静态类型**：Python 开启 `pyright` strict 模式，TypeScript 开启 `strict: true` 与 `noUncheckedIndexedAccess: true`；严禁使用 `any`、`@ts-ignore` 或 `# type: ignore`（平台条件导入除外）。
- **异步非阻塞原则**：`async def` 函数中严禁调用同步 `subprocess.run()`、`time.sleep()` 或阻塞型 `pathlib.Path` 文件 I/O（启用 Ruff `ASYNC` 含 `ASYNC109` / `ASYNC240` 与 `TID251` 强检）。
- **跨平台进程树安全清理**：拉起本地 CLI Agent 或验收子进程时必须创建独立进程组（POSIX 下 `start_new_session=True` 并用 `os.killpg` 清理；Windows 下用 `taskkill /F /T /PID` 清理），强杀、超时或应用退出时连带终止整棵子进程树。
- **Prompt 落盘与环境嫁接安全**：多行任务 Prompt 统一写入 `.harness/prompts/<task_id>.md` 安全传入，严禁长文本拼接 Shell 命令；隔离区嫁接的 `node_modules`（Windows Junction / POSIX Symlink）与 `.env*` 必须登记至 `.harness/env-links/<id>.json`，合并前剥离防泄密，清理隔离区前**必须先拆解链接指针（如 `os.rmdir` / `unlink`）再递归删目录**，严禁误删主仓库依赖。

## 4. 自主执行与验收工作流
1. **按阶段推进**：历史功能严格按照 `docs/specs/SPEC.md` 与 `docs/plans/IMPLEMENTATION_PLAN.md` 的 Milestone 0 至 4 顺序交付（基线 `7807b14`）；后续前端及最小只读预览重构严格按照 `docs/plans/FRONTEND_REFACTOR_PLAN.md` 的 Phase 0 至 5 顺序推进（Phase 0–4 纯前端，Phase 5 仅放开 `backend/core/workspace_files.py` 与只读文件浏览/预览接口；继续保持零业务 Rust、零 SQLite/WS 改动与双主题语义 Token），禁止跳步。
2. **测试驱动（TDD）**：每完成一个 `backend/db/`、`backend/core/` 或 `backend/api/` 模块，必须同步在 `backend/tests/` 下编写 `pytest` 测试，并保持 `test_architecture.py` 架构扫描全绿。
3. **结束前强制门禁（Verify-on-Stop）**：每次修改代码后，必须运行跨阶段一键门禁脚本，直到全部检查项返回退出码 `0` 才允许汇报完成：
   ```bash
   uv run --project backend python scripts/verify.py
   ```
