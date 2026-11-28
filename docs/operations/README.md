# 运维与运行手册 (`docs/operations/`)

本目录收录 Agent Harness 的本地环境搭建、开发/纯浏览器/桌面端运行、全栈质量门禁、PyInstaller Sidecar 构建、Tauri 安装包打包以及常见故障排障指引。

| 文档 | 核心内容 | 适用场景 |
| :--- | :--- | :--- |
| [OPERATIONS.md](./OPERATIONS.md) | 环境前置、三模运行、门禁校验、Sidecar/Tauri 构建、数据保护与故障 Runbook | 本地运行、打包交付与问题排查 |

## 相关规格与工程契约

- [ARCHITECTURE.md](../specs/ARCHITECTURE.md)：三模运行拓扑、磁盘持久化布局与架构不变量
- [API.md](../specs/API.md)：回环端口、Origin 白名单与三档鉴权规则
- [AGENTS.md](../../AGENTS.md)：强制验证工作流与本地仓库交付契约
