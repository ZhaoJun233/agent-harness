# 运维指南与 Runbook：Agent Harness 本地桌面工作台

> 本文所有命令、路径与参数均基于仓库现有脚本（[dev.py](../../scripts/dev.py)、[verify.py](../../scripts/verify.py)、[build_sidecar.py](../../scripts/build_sidecar.py)）编写，用于指导本地开发、验证、构建与日常运维排障。

---

## 1. 目的、范围与授权边界

- **目的**：指导开发者与维护者完成依赖安装、开发态/纯浏览器/桌面生产态启动、全栈门禁验收、PyInstaller Python Sidecar 重建、Tauri 打包与常见异常排障。
- **范围**：本机单人桌面工作环境（Windows `x86_64` 与 POSIX）及 GitHub Actions 双平台 CI/Release 流水线。
- **高影响动作边界**：
  - 本地依赖安装、测试运行、Sidecar 与 `--no-bundle` 构建可在仓库工作区内直接执行；
  - 对含 Windows Junction / POSIX Symlink 的 `.harness/worktrees/<id>` 目录执行人工清理前，必须先拆解链接指针再删目录，严禁直接递归删除；
  - 远端推送、标签发布与外部仓库操作需由维护者明确授权后再执行。

---

## 2. 环境前置条件

| 组件 | 最低要求 | 校验依据与说明 |
| :--- | :--- | :--- |
| **Python + `uv`** | `3.12+` | [backend/pyproject.toml](../../backend/pyproject.toml)；用于后端运行时与打包环境管理 |
| **Node.js + `pnpm`** | `Node.js 22+` / `pnpm 12.6.0`（`>=12`） | [frontend/package.json](../../frontend/package.json)；用于前端构建、Biome、TypeScript 与 Vitest |
| **Git** | `2.38+` | 需完整支持 `git worktree` 与 `--git-common-dir` |
| **Rust 工具链** | `rustc` / `cargo`（可选） | 仅 Tauri 桌面开发模式与桌面端构建必需；纯浏览器模式（`--web-only`）无需安装 |
| **本地 CLI 工具** | 按需安装 | `claude`、`codex`、`gemini` 或系统 Shell（Windows 探测 `pwsh`/`powershell`/`cmd.exe`；POSIX 探测 `$SHELL`/`bash`/`zsh`/`sh`） |
| **本地浏览器（可选）** | Edge / Chrome / Chromium | 仅 Phase C2 页面预览 Design Mode 勾选像素截图与深度 Console/Network 日志采集时按需调用；未安装时自动优雅降级为纯文本批注 |

---

## 3. 安装、启动与日常运行操作

### 步骤 3.1：首次依赖安装

- **工作目录**：仓库根目录（Windows/POSIX 通用）
- **命令**：
  ```bash
  uv sync --project backend --dev
  pnpm --dir frontend install
  ```
- **预期证据**：生成或同步 `backend/.venv/` 与 `frontend/node_modules/`，无依赖报错退出。
- **失败停止条件**：依赖锁校验或网络解析失败时停止并保留错误输出。

### 步骤 3.2：Tauri 桌面开发态启动

- **工作目录**：仓库根目录
- **命令**：
  ```bash
  uv run --project backend python scripts/dev.py --workspace <可选目标仓库路径>
  ```
- **关键行为说明**：
  - 预检 `18420`（后端）与 `5173`（前端）端口空闲，非 `--web-only` 模式下严禁修改 `--port`（因 [tauri.conf.json](../../src-tauri/tauri.conf.json) CSP 固定锁定 `18420`）；
  - 自动注入 `~/.cargo/bin`，在 `src-tauri/binaries/` 创建宿主 target triple 对应的占位可执行文件满足 `tauri dev` 编译前提；
  - Windows 下通过 [win_job.py](../../backend/core/win_job.py) 创建 Job Object 绑定全部子进程，POSIX 下创建独立会话，任意主进程退出或 `Ctrl+C` 时连带终止进程树。
- **预期证据**：控制台输出 `[OK] Backend http://127.0.0.1:18420 & Frontend ready.` 并自动打开桌面窗口。

### 步骤 3.3：纯浏览器模式启动（无 Rust 依赖）

- **方式 A（推荐一键拉起）**：
  ```bash
  uv run --project backend python scripts/dev.py --web-only --port 18420 --workspace <可选路径>
  ```
  - `--web-only` 支持自定义 `--port`（`1..65535`），自动注入 `VITE_HARNESS_API_URL` 到前端。
- **方式 B（分终端调试）**：
  ```bash
  # 终端 1（仓库根目录）
  uv run --project backend python backend/main.py --allow-dev-origin --port 18420
  # 终端 2（目录 frontend/）
  pnpm dev
  ```
  - 浏览器访问 `http://127.0.0.1:5173` 或 `http://localhost:5173`。

### 步骤 3.4：独立后端服务 CLI 参数参考（[watchdog.py](../../backend/api/watchdog.py)）

直接运行 `backend/main.py` 或打包后的 Sidecar 二进制支持以下参数：

- `--host`：`127.0.0.1` 或 `localhost`（默认 `127.0.0.1`）
- `--port`：`1..65535`（默认 `18420`）
- `--workspace`：初始挂载仓库路径（未传入且当前工作目录不可写时回退至用户数据目录 `workspace/`）
- `--parent-pid`：父进程 PID；看门狗每 `0.25s` 轮询父进程存活，父进程退出后先清空审批作用域再触发优雅停机（`timeout_graceful_shutdown=2s`）
- `--allow-dev-origin`：开发模式开关；显式开启本地 `5173` 开发白名单与 `/docs`、`/redoc`、`/openapi.json`（生产 Sidecar 默认关闭）

---

## 4. 全栈质量门禁（Verify-on-Stop）

每次改动代码后，必须在仓库根目录执行：

```powershell
# Windows PowerShell（推荐禁用 ruff 缓存防只读/陈旧命中）
$env:RUFF_NO_CACHE="true"; uv run --project backend python scripts/verify.py
```

```bash
# POSIX
RUFF_NO_CACHE=true uv run --project backend python scripts/verify.py
```

- **核验序列（前序 AST 行数扫描 + 共 11 项命令步骤，全部返回 `0` 才算通过）**：
  1. AST 物理体量扫描（[verify.py](../../scripts/verify.py) `_scan_budgets`：统一扫描 `backend/` 与 `scripts/` 下 Python、`frontend/src/` 下 TS/TSX 及 `scripts/check_ts_budgets.mjs` `<= 250` 行，并检 Python `<= 5` 形参与 `<= 5` 公开方法；`src-tauri/` 下 `.rs` 文件 `<= 250` 行预算与零业务 Rust 红线在第 5 步 `pytest` 架构单测 `test_architecture_fe_rust.py` 中执行）
  2. `ruff check`（含导入分层禁令与 `ASYNC` 异步规则）
  3. `ruff format --check`（格式一致性核验）
  4. `pyright` 严格静态类型检查（`backend` 与 `scripts`）
  5. `pytest -v` 全量后端单元、集成与架构测试（Windows 下跳过仅 POSIX 进程组用例）
  6. `tsc -p tsconfig.app.json --noEmit` 与 `tsc -p tsconfig.test.json --noEmit`
  7. `pnpm exec biome check src tests`（含认知复杂度 `<= 12` 与禁止 `any`）
  8. `pnpm test`（Vitest 前端测试套件）
  9. `node scripts/check_ts_budgets.mjs`（仅检 TypeScript AST 参数 `<= 5` 与公开方法 `<= 5` 预算；全库行数由 `verify.py` 统一扫描）
  10. `pnpm exec vite build`（构建 `frontend/dist/` 静态产物）
  11. `cargo check`（检查 `src-tauri/` 桌面壳编译；若无真实 Sidecar 会自动生成占位文件）

---

## 5. PyInstaller Sidecar 构建与桌面端打包

> **重要提醒**：每当 `backend/` 代码发生任何变更后，若使用 `tauri build` 或脱离 `dev.py` 运行生产桌面端，必须先重建 Sidecar 二进制，否则桌面包仍将嵌入旧版本后端。

### 步骤 5.1：打包单文件 Python Sidecar

- **命令**（仓库根目录）：
  ```bash
  uv run --project backend --no-dev --group packaging python scripts/build_sidecar.py
  ```
- **核心约束**：
  - 自动解析 `rustc -vV` 中的 host target triple 并强校验与打包 Python 位数/OS 一致（不支持跨系统交叉打包）；
  - Windows 自动携带 `--collect-all winpty`，POSIX 携带 `--hidden-import ptyprocess`，并显式声明 `uvicorn.lifespan.off` 与 `websockets>=13.0`；构建完成后自动清理 `backend/build/pyinstaller` 临时目录；
  - 输出产物：`src-tauri/binaries/agent-harness-backend-<target_triple>[.exe]`（已在 `.gitignore` 中排除追踪）。
- **预期证据**：输出 `[OK] Built sidecar: ... (XX.XX MiB)`，退出码 `0`。

### 步骤 5.2：Tauri 桌面应用打包

- **命令**（**必须在仓库根目录执行**，勿在 `frontend/` 目录内通过 `pnpm exec` 调用以免 Tauri 无法识别 `src-tauri/`）：
  ```powershell
  # Windows：仅构建可执行程序（跳过安装包）
  .\frontend\node_modules\.bin\tauri.cmd build --no-bundle
  # Windows：完整生成安装包（NSIS / MSI）
  .\frontend\node_modules\.bin\tauri.cmd build
  ```
  ```bash
  # POSIX
  ./frontend/node_modules/.bin/tauri build
  ```
- **产物位置**：`src-tauri/target/release/agent-harness[.exe]` 及对应平台 `bundle/` 安装包。

### 步骤 5.3：打包后最小冒烟验证

在独立临时目录初始化测试 Git 仓库，使用空闲端口（如 `18429`）并设置隔离 `HOME`/`USERPROFILE` 启动 Sidecar 后校验：

1. `GET /api/health` 返回 `200` 且 `app === "agent-harness"`，并通过 `GET /api/workspaces`（携带 `X-Harness-Client: desktop-ui`）取得当前 `active_workspace_id`（记为 `{ws_id}`）；
2. 未携带 `X-Harness-Client` 访问 `/api/workspaces/{ws_id}/files` 返回 `403`；
3. 携带 `X-Harness-Client: desktop-ui` 访问 `/api/workspaces/{ws_id}/files`、`/api/workspaces/{ws_id}/file?path=README.md` 与 `/api/workspaces/{ws_id}/preview/cdp-status` 返回 `200`；
4. 访问 `/api/workspaces/{ws_id}/file?path=../outside` 返回 `403`，访问 `/api/workspaces/{ws_id}/file?path=.env` 返回 `200` 且 `redacted: true, content: null`；
5. 验证完成后通过系统进程树命令终止测试进程并核实测试端口释放。

---

## 6. 数据保护、持久化位置与恢复

| 数据分类 | 位置 | 备份与清理注意事项 |
| :--- | :--- | :--- |
| **任务队列与隔离舱状态** | `<repo_root>/.harness/blackboard.db`（WAL） | 删除任务/切换仓库前确认无运行中进程；`git exclude` 已忽略 `.harness/` |
| **隔离舱源码与环境嫁接** | `<repo_root>/.harness/worktrees/<id>` + `.harness/env-links/<id>.json` | **严禁**对含 Junction 的目录直接执行 `rm -rf` 或资源管理器误操作前未拆指针；应优先通过 UI / `DELETE /api/workspaces/{ws_id}/worktrees/{id}` 清理 |
| **Design Mode 批注与 CDP 截图** | `<repo_root>/.harness/design-notes/` 与 `<repo_root>/.harness/design-captures/` | 存放可视化批注 Markdown 与按需截取的局部 PNG（单图上限 `8 MB`）；已受 `.harness/` Git exclude 忽略，可按需安全清理 |
| **常驻打开工作区清单** | Windows `%LOCALAPPDATA%\AgentHarness\open_workspaces.json`；POSIX `~/.agent-harness/open_workspaces.json` | 跨重启持久化已挂载仓库列表（上限 `8` 仓）与聚焦路径，带 `.lock` 跨实例并发写锁；支持直接删除重建 |
| **最近工作区索引** | Windows `%LOCALAPPDATA%\AgentHarness\recent_workspaces.json`；POSIX `~/.agent-harness/recent_workspaces.json` | 带 `.lock` 跨实例并发写锁；支持直接删除重建 |
| **前端界面与别名偏好** | 浏览器 `localStorage` | 包含主题、左右侧栏尺寸、终端字号及按 `repo_root` 隔离的 Agent 别名 |

---

## 7. 常见故障排障 Runbook

### 故障 1：`18420` 端口冲突或双桌面窗口报错（`PORT_CONFLICT` / `409 Conflict`）

- **可观察现象**：`StartupGuard` 显示端口被占用、非 Agent Harness 响应或提示后端属于另一个桌面窗口（`Backend instance belongs to a different desktop window`）。
- **定位排查**：
  ```powershell
  # Windows 排查占用 18420 端口及残留 sidecar
  Get-NetTCPConnection -LocalPort 18420 -ErrorAction SilentlyContinue | Select-Object LocalAddress, LocalPort, State, OwningProcess
  Get-Process -Name "*agent-harness*" -ErrorAction SilentlyContinue
  ```
- **处置**：关闭旧的 `Agent Harness` 桌面窗或终止残留进程后点击重试；纯浏览器并行多开时改用 `dev.py --web-only --port <其他端口>`。

### 故障 2：Worktree 清理报 `409 Conflict` 或目录锁定无法删除

- **可观察现象**：调用清理隔离区时提示存在未受管符号链接、符号链接环、目标目录被篡改或进程占用文件锁。
- **处置原则**：
  1. 首先检查是否有终端或外部工具占用了 `.harness/worktrees/<id>`（例如杀毒软件或开启的 IDE）；
  2. 若存在异常未托管符号链接，按提示核实无误后手工使用**仅删除链接自身**的命令移除指针（Windows 目录 Junction 用 `cmd /c rmdir <junction_path>`，**禁止** `Remove-Item -Recurse`；POSIX 用 `unlink <path>`）；
  3. 确认主仓库 `node_modules` 与 `.env*` 未受影响后，重新点击前端「清理隔离区」。

### 故障 3：外部 CLI 启动显示灰灯或嵌套会话异常

- **可观察现象**：顶栏 CLI 预设状态显示不可用或启动失败。
- **定位排查**：确认对应 CLI 可执行文件（`claude`、`codex`、`gemini`、`pwsh`/`cmd.exe`）位于当前 `PATH`；后端 [presets.py](../../backend/core/presets.py) 会在探测与启动子进程时自动剔除 `CLAUDECODE` 环境变量避免嵌套拦截，如在外部终端独立测试也应清理该变量。

### 故障 4：异常强退出后的子进程树清理

- **Windows**：
  ```powershell
  taskkill /F /T /PID <pid>
  ```
- **POSIX**：
  ```bash
  kill -TERM -- -<pgid>
  ```

### 故障 5：内置页面预览连接 `403` 或 CDP 截图降级不可用

- **可观察现象**：在「页面预览」输入目标 URL 点击连接返回 `403 FORBIDDEN`，或 Design Mode 勾选框提示不可用/保存批注时仅落盘纯文本并附 `capture_warning`。
- **定位排查与处置**：
  1. 代理强制 SSRF 白名单：仅允许 `http://127.0.0.1:<port>`、`http://localhost:<port>` 或 `http://[::1]:<port>`，且禁止指向后端 `api_port`（默认 `18420`）或已有预览代理端口；请确认目标前端开发服已在本地回环监听。
  2. CDP 截图探测与沙箱策略：Windows 优先扫描受信任安装目录下的 `Microsoft Edge` / `Google Chrome` / `Chromium` 并忽略当前工作目录与 `.bat`/`.cmd`；Linux 优先探测 `.deb` 版 `Google Chrome` / `Microsoft Edge` 再回退 `Chromium`，POSIX `PATH` 探测同样过滤 `.`/CWD 且保留符号链接原名（兼容 Snap 与包装脚本 `argv[0]`），Linux 启动自动附带 `--disable-dev-shm-usage` 并保持 Chromium 沙箱开启（不使用 `--no-sandbox`）。若本机未安装或超时，系统自动降级保存纯文本 `.harness/design-notes/dn-*.md` 而不阻塞工作流。
  3. **Ubuntu 24.04 AppArmor 限制排查**：Ubuntu 24.04 默认启用 `kernel.apparmor_restrict_unprivileged_userns=1`，若无头浏览器因无法创建沙箱命名空间提前退出导致截图降级，请确认系统已加载对应浏览器 AppArmor Profile（如 `/etc/apparmor.d/chrome`）并安装 `.deb` 版 Chrome/Edge；在受控测试环境或 CI runner 中也可通过 `sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0` 放行非特权用户命名空间。

---

## 8. CI / CD 自动化流水线（GitHub Actions）

仓库已配置双工作流（见 `.github/workflows/`）：

- **持续集成（[.github/workflows/ci.yml](../../.github/workflows/ci.yml)）**：
  - **触发条件**：`push`（`main`）、`pull_request`（`main`）及手动触发（`workflow_dispatch`）；
  - **运行矩阵**：`ubuntu-latest` + `windows-latest`（`fail-fast: false`）；
  - **执行动作**：安装冻结依赖（`uv sync --project backend --dev --frozen` 与 `pnpm --dir frontend install --frozen-lockfile`）；在 `ubuntu-latest` 上安装 Tauri 系统依赖并在存在 `/proc/sys/kernel/apparmor_restrict_unprivileged_userns` 时放行非特权 userns（使真实浏览器 CDP 冒烟测试在保留 Chromium 沙箱的前提下通过），随后运行全栈门禁 `scripts/verify.py`，并在 Linux runner 额外执行核心文档相对链接校验。
- **桌面端打包与草稿发布（[.github/workflows/release.yml](../../.github/workflows/release.yml)）**：
  - **触发条件**：推送 `v*` 标签或手动触发（`workflow_dispatch`）；
  - **运行矩阵**：`ubuntu-latest`（构建 `.deb`）+ `windows-latest`（构建 `.exe` NSIS / `.msi`）；先校验 `tauri.conf.json`、`Cargo.toml`、`backend/pyproject.toml`、`frontend/package.json` 四处版本号与 tag 一致，再以 `--no-dev --group packaging --frozen` 依次执行 `scripts/build_sidecar.py`、Sidecar 生产冒烟（`/api/health`、`/api/workspaces`、`/preview/cdp-status`）与 `tauri build`；
  - **产物保留与发布**：安装包作为 Workflow Artifacts 保留 14 天；若由 `v*` 标签触发，构建完成后自动创建/更新 GitHub Draft Release（`draft: true`）并附带全部安装包。

---

## 9. 回滚与维护触发

- **代码与配置回滚**：仓库按功能阶段维护原子提交，可针对独立提交执行 `git revert <sha>` 回滚，并在回滚后重跑 `scripts/verify.py` 与 `scripts/build_sidecar.py`。
- **更新触发**：当新增 CLI 参数、修改默认端口/Origin、调整构建脚本参数、修改 CI 工作流或变更数据落盘路径时，必须同步更新本手册与 [ARCHITECTURE.md](../specs/ARCHITECTURE.md)。
