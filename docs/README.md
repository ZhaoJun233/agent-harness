# Agent Harness 项目文档中心 (`docs/`)

本目录统一收录 Agent Harness 的业务规则、系统架构、跨进程接口契约、工程编码规范与本地运维手册；快速上手入口见 [README.md](../README.md)。

## 文档导航总表

| 分类 | 文档 / 目录 | 用途说明 |
| :--- | :--- | :--- |
| **快速上手** | [README.md](../README.md) | 项目简介、技术栈、环境要求、启动方式、构建与 CLI Hook 说明 |
| **业务规格 (`specs/`)** | [BUSINESS.md](./specs/BUSINESS.md) | 产品定位、用户角色、核心状态机、Worktree 隔离与工作台交互业务规则 |
| **架构文档 (`specs/`)** | [ARCHITECTURE.md](./specs/ARCHITECTURE.md) | 系统边界、三模运行拓扑、四层单向模块职责、持久化布局与架构不变量 |
| **接口文档 (`specs/`)** | [API.md](./specs/API.md) | 33 个 REST 端点、2 条 WS 通道、鉴权守卫、错误码与 Hook 接入契约 |
| **技术规格 (`specs/`)** | [SPEC.md](./specs/SPEC.md) | 总规格索引：系统分层架构、前后端 1:1 契约总览与核心子系统规范 |
| **工程规范 (`specs/`)** | [CLEAN_CODE.md](./specs/CLEAN_CODE.md) | 零耦合结构硬约束（`<= 250` 行、`<= 5` 参数、`<= 5` 公开方法）与精简注释规范 |
| **运维文档 (`operations/`)** | [OPERATIONS.md](./operations/OPERATIONS.md) · [目录入口](./operations/README.md) | 依赖安装、三模运行、门禁校验、Sidecar/Tauri 打包、CI/CD 与排障 Runbook |
