<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/lockbay_icon_dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="./assets/lockbay_icon_light.svg" />
    <img src="./assets/lockbay_icon_light.svg" alt="Lockbay" width="72" />
  </picture>
</p>

<div align="center">

# Lockbay

**本地优先的 AI 编码工作台。给出一个目标，让多个 Agent 在独立工作树里并行改代码，再交给独立的 Agent 审查。**

![Rust](https://img.shields.io/badge/Rust-262320?style=flat&logo=rust&logoColor=DEA584)
![Tauri v2](https://img.shields.io/badge/Tauri_v2-262320?style=flat&logo=tauri&logoColor=24C8DB)
![React 19](https://img.shields.io/badge/React_19-262320?style=flat&logo=react&logoColor=61DAFB)
![TypeScript](https://img.shields.io/badge/TypeScript-262320?style=flat&logo=typescript&logoColor=3178C6)

[为什么是 Lockbay](#为什么是-lockbay) · [核心能力](#核心能力) · [快速开始](#快速开始) · [工作原理](#工作原理) · [开发与验证](#开发与验证)

</div>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/preview_dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="./assets/preview_light.png" />
    <img src="./assets/preview_dark.png" alt="Lockbay 工作台主界面：工作区与会话导航、多进程对话编排、进程树与实时检视器" width="100%" />
  </picture>
</p>

<details>
<summary>查看暗色 / 浅色双主题对比</summary>
<br />
<table>
  <tr>
    <td align="center" width="50%">
      <img src="./assets/preview_dark.png" alt="Lockbay 暗色主题工作台" width="100%" />
      <br />
      <sub>暗色主题（Dark）</sub>
    </td>
    <td align="center" width="50%">
      <img src="./assets/preview_light.png" alt="Lockbay 浅色主题工作台" width="100%" />
      <br />
      <sub>浅色主题（Light）</sub>
    </td>
  </tr>
</table>
</details>

## 为什么是 Lockbay

让一个 Agent 改接口、另一个改界面，往往还得自己开终端、分目录、来回复制上下文，最后再找人复核。
在 Lockbay 里，你只需描述目标，随时从进程树看谁在做什么、哪一步需要你决定，无需预先配置一组固定角色。

## 核心能力

- **一个入口，按需分工。** 主 Agent（Root）可并行派出 Probe 只读探索、Worker 编写代码，再让 Reviewer 用全新上下文独立复核。进程退出后自动清理资源。
- **并行修改互不覆盖。** 每个 Worker 都在独立的 Git Worktree 中改代码。Root 可按顺序合入成功任务的快照，遇到冲突时回退。
- **对话与终端并排看。** 在对话里跟进工具调用和差异，切到终端看原始输出，或分屏对照。切换视图不重连；需要亲自操作时可打开交互式 PTY 终端。
- **沿用本机工具，控制用量。** 接入 Claude Code、Codex 或自定义命令，共享 Skills 和 MCP Hub。按任务设置预算硬限额，查看已上报的 Token、费用和缺报情况。
- **桌面常驻，记录留在本机。** Rust 守护进程管理任务，本地 SQLite 保存对话和用量。无边框桌面应用支持单实例、系统托盘和深浅主题。

## 快速开始

### 从源码启动

准备 Git、[Rust 1.100.0](./rust-toolchain.toml)、Node.js 22.12+、pnpm 12+（CI 使用 12.6.0）、Python 3.12+ 和 [Tauri v2 系统依赖](https://v2.tauri.app/start/prerequisites/)。
先在终端确认 `claude` 或 `codex` 至少有一个已安装并能正常使用。

```bash
git clone https://github.com/ZhaoJun233/lockbay.git && cd lockbay
pnpm --dir frontend install --frozen-lockfile
python scripts/dev.py
```

使用 Bash 或 PowerShell 7+。如果系统只有 `python3`，请用它替换 `python`。
启动器会编译并启动 `lockbayd`，拉起前端和桌面窗口。请确保本机端口 `18420` 和 `5173` 空闲。

### 试一次并行开发

1. **打开仓库。** 在工作台打开一个可信的本地 Git 仓库，按 `Ctrl+K` 选择「新建 Goal 对话」。
2. **描述目标。** 选择已配置的 CLI，输入一个能验收的目标，例如：

   > 为搜索增加按日期筛选。并行实现后端参数校验和前端日期选择器，补上测试，再独立检查跨时区的边界情况。

3. **跟进结果。** 展开「任务 / 进程树」查看进度，按 `Alt+A` 处理提问或审批。用 `Alt+3` 分屏对照输出和对话，在检视器查看 Diff，按需给进程发消息调整方向。

<details>
<summary>常用快捷键</summary>

| 快捷键 | 操作 |
| --- | --- |
| `Ctrl+K` / `Ctrl+,` | 命令面板 / 设置 |
| `Alt+1` / `Alt+2` / `Alt+3` | 对话 / 终端 / 分屏 |
| `Alt+A` | 聚焦待审批项或子进程提问 |
| `Ctrl+B` / `Ctrl+J` | 切换左侧栏 / 右侧检视器 |
| `Ctrl+Shift+L` | 切换外观 |

</details>

## 工作原理

```mermaid
flowchart LR
  UI["桌面工作台 · Tauri v2 + React 19"] <-->|HTTP / WebSocket| D["Rust 守护进程 · lockbayd"]
  D <--> DB["本地 SQLite"]
  D <--> R["Root · 本机编码 CLI"]
  R --> W["Worker · 各自独立的 Worktree"]
  R --> P["Probe · 只读探索"]
  R --> V["Reviewer · 独立审查"]
```

Root 默认使用独立工作树，也可选择共享目录；`Full Access` 必须使用独立工作树。Probe 和 Reviewer 在仓库根目录运行，受只读权限约束。
未合入或失败的 Worker 工作树会暂时保留，可在「Worktrees & Audit」查看差异和预计回收时间。

命令策略不是操作系统沙箱，请只运行可信仓库和命令。模型请求是否离开本机，取决于所用 CLI 和服务商的配置。

## 开发与验证

只调试浏览器界面时，用 `python scripts/dev.py --web-only` 代替桌面启动命令，再打开 `http://127.0.0.1:5173`。

<details>
<summary>CLI 与外部 Hook</summary>

在守护进程运行时，从仓库根目录另开终端：

```bash
cargo run --locked --bin lockbay -- health
cargo run --locked --bin lockbay -- workspaces
cargo run --locked --bin lockbay -- goal --help
cargo run --locked --bin lockbay -- kernel --help
```

控制面 CLI 默认读取 `~/.lockbay/daemon.token`，也可使用 `LOCKBAY_TOKEN`。
用 `goal create --workspace <ws_id> --title "标题" --prompt "任务"` 创建目标；`goal list`、`message` 和 `cancel` 用于查询、补充指令和取消。
`lockbay kernel` 供受管进程使用，凭 `LOCKBAY_PROC_TOKEN` 和 `LOCKBAY_PROCESS_ID` 按权限调用。

手动或调度槽位的外部 Hook 可向 `POST /api/policy/check` 发送 JSON，携带 `Authorization: Bearer <token>` 和 `X-Lockbay-Client: cli-hook`。
请求包含 `workspace_id`、`agent_id`、`task_id`、`command` 和 `cwd`；前两项取自 `LOCKBAY_WORKSPACE_ID` 和 `LOCKBAY_AGENT_ID`。进程树内的提问另走 `ask` / `reply`。

</details>

<details>
<summary>质量门禁与桌面打包</summary>

首次验证先安装与 CI 一致的依赖检查工具：

```bash
cargo install cargo-machete --version 0.10.1 --locked
cargo install cargo-deny --version 0.22.3 --locked
```

按需选择检查入口。完整门禁覆盖源码体量、Rust 检查与测试、前端类型检查、Biome、Vitest、Vite 构建和 Tauri 检查。

```bash
cargo xtask tier1                       # 快速检查
python scripts/verify.py                # 完整门禁
cargo xtask tier2                       # CI 入口，调用上面的完整门禁
pnpm --dir frontend run check:unused    # 单独检查前端未使用项
```

打包前先运行 `cargo xtask stage-binaries --release` 暂存原生二进制，再按平台选择一条命令：

```bash
./frontend/node_modules/.bin/tauri build         # Linux
.\frontend\node_modules\.bin\tauri.cmd build     # Windows PowerShell
```

</details>
