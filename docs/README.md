# Lockbay 文档索引

本目录记录 Lockbay（Local Single-Entry Multi-Process Agent OS）当前实现与历史规划。
文档中的可执行事实以仓库当前源码为准；架构入口请先读根目录 [README.md](../README.md)。

## 当前有效文档

| 文档 | 范围 | 状态 |
| :--- | :--- | :--- |
| [README.md](../README.md) | 产品定位、界面与能力展示、核心特性、架构、快捷键、快速开始与门禁 | 当前 |
| [docs/specs/API.md](./specs/API.md) | 个人中枢 REST 增量契约、终端 / 只读回看、调度快照与用量网关契约 | 当前 |
| [docs/operations/CONFIGURATION.md](./operations/CONFIGURATION.md) | 数据目录、TOML v1、Skills / MCP Hub、鉴权、预算、网关、备份恢复与排障 | 当前 |
| [docs/plans/AGENT_OS_ARCHITECTURE_PLAN.md](./plans/AGENT_OS_ARCHITECTURE_PLAN.md) | Agent OS 架构定稿（多进程、双轨 Transcript、Skills / McpHub、两阶段 GC）；Phase 1–4 已落地 | 定稿 + 已实现 |
| [docs/plans/agent-os-ui/CHAT_DUALMODE_UI_SPEC.md](./plans/agent-os-ui/CHAT_DUALMODE_UI_SPEC.md) | 主工作台 Chat / CLI 双模式视觉与交互规范；Phase 3 已落地 | 定稿 + 已实现 |
| [docs/plans/agent-os-ui/SECONDARY_PAGES_UI_SPEC.md](./plans/agent-os-ui/SECONDARY_PAGES_UI_SPEC.md) | 设置页与二级核心页视觉、交互与契约规范；Phase 4 已落地 | 定稿 + 已实现 |
| [docs/plans/PHASE5_RUNTIME_DESKTOP_PLAN.md](./plans/PHASE5_RUNTIME_DESKTOP_PLAN.md) | Phase 5 多 Provider 运行时、Tauri v2 桌面端闭环与交互收口规划（Batch 5A / 5B / 5C） | 定稿待实施 |
| [docs/plans/agent-os-ui/ORCA_UI_REFERENCE_DIGEST.md](./plans/agent-os-ui/ORCA_UI_REFERENCE_DIGEST.md) | Orca 桌面 ADE 空间比例与组件原语参考摘要（零第三方代码 / 运行时耦合） | 参考 |
| [models/CONTRACTS.md](../models/CONTRACTS.md) / [models/README.md](../models/README.md) | TLA+ 有限模型与可执行契约、属性语料与运行方式 | 当前 |
| [tests/loopback/HISTORY_BEHAVIOR.md](../tests/loopback/HISTORY_BEHAVIOR.md) | 历史协议行为回放、双轨可见语义与因果独立验收 | 当前 |

## 历史规划归档

以下文档保留原始定稿内容与基线上下文；其中出现的 `backend/`、FastAPI、固定 `agent-1..4` 槽位等表述属于迁移前历史基线，
当前实现已全部切换为纯 Rust `lockbayd`、`lockbay` CLI、Tauri v2 薄壳与 React 19 前端，Agent OS Phase 1–4 已交付并验证。

| 文档 | 说明 |
| :--- | :--- |
| [docs/plans/LOCKBAY_MIGRATION_PLAN.md](./plans/LOCKBAY_MIGRATION_PLAN.md) | 旧版 FastAPI 原型向纯 Rust `lockbayd` 迁移的规划与阶段检查点（迁移已完成，`backend/` 已删除） |
| [docs/plans/ADE_UPGRADE_PLAN.md](./plans/ADE_UPGRADE_PLAN.md) | 多仓常驻 ADE、CodeMirror 6 编辑器与本机回环预览代理的历史演进规划（功能已落地） |
| [docs/plans/FRONTEND_UX_POLISH_PLAN.md](./plans/FRONTEND_UX_POLISH_PLAN.md) | 自由工作台、拖拽分屏与视觉体感升级记录（Phase 1–4 已完成） |

## 界面视觉资源

`plans/agent-os-ui/` 下包含定稿界面预览图（`v2_*.png`）、交互原型 `secondary_pages_prototype.html` 与品牌矢量图标
`lockbay_icon_dark.svg` / `lockbay_icon_light.svg`；当前代码事实以 `frontend/src/` 与 `crates/` 为准。
