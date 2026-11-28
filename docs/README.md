# Agent Harness 项目文档中心 (`docs/`)

本目录统一收录项目的架构规格、工程规范、实施计划与前端视觉设计资产；仓库根目录仅保留行业标准入口 [AGENTS.md](../AGENTS.md)（Agent 开发契约）与 [README.md](../README.md)（快速上手指南）。

## 文档导航总表

| 分类 | 文档 / 目录 | 用途说明 | 当前状态 |
| :--- | :--- | :--- | :--- |
| **根目录入口** | [AGENTS.md](../AGENTS.md) | 零业务 Rust、前后端四层单向依赖、静态门禁与流程总契约 | 现行生效 |
| **根目录入口** | [README.md](../README.md) | 环境要求、开发秒开、纯浏览器模式、门禁运行与 CLI Hook 配置 | 现行生效 |
| **技术规格 (`specs/`)** | [SPEC.md](./specs/SPEC.md) | 总规格索引：前后端 1:1 契约总览与里程碑边界 | 现行生效（基线 `1983475`） |
| **业务规格 (`specs/`)** | [BUSINESS.md](./specs/BUSINESS.md) | 产品定位、用户角色、核心状态机、Worktree 隔离与工作台交互业务规则 | 现行生效（`1983475`） |
| **架构文档 (`specs/`)** | [ARCHITECTURE.md](./specs/ARCHITECTURE.md) | 系统边界、三模运行拓扑、四层单向模块职责、持久化布局与架构不变量 | 现行生效（`1983475`） |
| **接口文档 (`specs/`)** | [API.md](./specs/API.md) | 23 个 REST 端点、2 条 WS 通道、鉴权守卫、错误码与 Hook 接入契约 | 现行生效（`1983475`） |
| **工程规范 (`specs/`)** | [CLEAN_CODE.md](./specs/CLEAN_CODE.md) | 零耦合结构硬约束（`<= 250` 行、`<= 5` 参数、`<= 5` 公开方法）与极简注释规范 | 现行生效 |
| **运维文档 (`operations/`)** | [OPERATIONS.md](./operations/OPERATIONS.md) · [目录入口](./operations/README.md) | 依赖安装、三模运行、门禁校验、Sidecar/Tauri 打包与排障 Runbook | 现行生效（`1983475`） |
| **实施计划 (`plans/`)** | [IMPLEMENTATION_PLAN.md](./plans/IMPLEMENTATION_PLAN.md) | Milestone 0–4 全链路实施计划、17 项升级细节与初始模块预算表 | ✅ 已交付（基线 `7807b14`） |
| **重构计划 (`plans/`)** | [FRONTEND_REFACTOR_PLAN.md](./plans/FRONTEND_REFACTOR_PLAN.md) | 基于 `7807b14` 实测截图与 Orca/ElevenLabs 设计对标的前端与最小只读预览重构计划（Phase 0–5，D1 修订 + D2–D8 已锁定） | ✅ 已交付并验收通过（`7a8bd05` + `1983475`，2026-11-28） |
| **视觉设计 (`design/`)** | [FIGMA_DESIGN_REVIEW.md](./design/FIGMA_DESIGN_REVIEW.md) | ElevenLabs UI × Orca IDE 双主题规范、Figma v2（`4/4 PASS`）+ `/frontend-design` 交互原型渲染（`3/3 PASS`） | ✅ 全态视觉自检通过（`4+3`） |
| **交互原型 (`design/`)** | [workbench-v2-interactive.html](./design/prototype/workbench-v2-interactive.html) | 单文件高保真交互设计原型（支持 Dark/Light/System 切换、工作区-Agent 树展开、F2/IME 重命名、右键菜单与文件预览） | ✅ 浏览器交互自检 & `3/3 PASS` |
| **渲染资产 (`design/`)** | [figma-renders/](./design/figma-renders/01-desktop-workbench-1440x900.png) · [prototype-renders/](./design/prototype-renders/05-workspace-tree-file-preview-dark-1440x900.png) | Figma v2 暗色基准图（`01`–`04`）与 `/frontend-design` 双主题增量状态图（`05`–`07`） | 现行设计基准 |
| **早期线框 (`design/`)** | [wireframes/](./design/wireframes/01-desktop-workbench-1440x900.svg) | 早期信息架构 SVG 线框存档（样式已升级至 Figma v2 与交互原型，仅作结构对照） | 历史存档 |
