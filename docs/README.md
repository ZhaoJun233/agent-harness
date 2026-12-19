# Lockbay 文档索引

本目录记录 Lockbay（Local Single-Entry Multi-Process Agent OS）当前实现与活跃计划。
文档中的可执行事实以仓库当前源码为准；架构入口请先读根目录 [README.md](../README.md)。

## 当前有效文档

| 文档 | 范围 | 状态 |
| :--- | :--- | :--- |
| [README.md](../README.md) | 产品定位、界面与能力展示、核心特性、架构、快捷键、快速开始与门禁 | 当前 |
| [docs/specs/API.md](./specs/API.md) | 个人中枢 REST 增量契约、终端 / 只读回看、调度快照与用量网关契约 | 当前 |
| [docs/operations/CONFIGURATION.md](./operations/CONFIGURATION.md) | 数据目录、TOML v1、Skills / MCP Hub、鉴权、预算、网关、备份恢复与排障 | 当前 |
| [docs/plans/PHASE5_RUNTIME_DESKTOP_PLAN.md](./plans/PHASE5_RUNTIME_DESKTOP_PLAN.md) | Phase 5 多 Provider 运行时、Tauri v2 桌面端闭环与交互收口规划（Batch 5A / 5B / 5C） | 已落地（历史基线 430aa032 已双路复验：5A-1 / 5A-2 / 5B / 5C 已实现并通过离线门禁；本机三家 CLI 实测：Claude 2.1.348 参数/流式/续接/用量全匹配、Codex 0.178.0 替代模型通过（本机 ChatGPT 账号默认模型 gpt-5.3-codex 受限）、Gemini 未安装保持 fail-closed；Windows `--no-bundle` 实包烟测 5/5，MSI/NSIS 已产出但非管理员会话安装尝试失败、`installed` 未运行；本轮收尾改动复验记录见报告） |
| [docs/plans/agent-os-ui/CHAT_DUALMODE_UI_SPEC.md](./plans/agent-os-ui/CHAT_DUALMODE_UI_SPEC.md) | 主工作台 Chat / CLI 双模式视觉与交互规范（Phase 5 交互收口的上游基线） | 当前规范 |
| [docs/plans/agent-os-ui/SECONDARY_PAGES_UI_SPEC.md](./plans/agent-os-ui/SECONDARY_PAGES_UI_SPEC.md) | 设置页与二级核心页视觉、交互与契约规范（含后续桌面仲裁 / 手动 GC 待解锁约束） | 当前规范 |
| [docs/plans/agent-os-ui/ORCA_UI_REFERENCE_DIGEST.md](./plans/agent-os-ui/ORCA_UI_REFERENCE_DIGEST.md) | Orca 桌面 ADE 空间比例与组件原语参考摘要（零第三方代码 / 运行时耦合） | 参考 |
| [models/CONTRACTS.md](../models/CONTRACTS.md) / [models/README.md](../models/README.md) | TLA+ 有限模型与可执行契约、属性语料与运行方式 | 当前 |
| [tests/loopback/HISTORY_BEHAVIOR.md](../tests/loopback/HISTORY_BEHAVIOR.md) | 历史协议行为回放、双轨可见语义与因果独立验收 | 当前 |

## 界面视觉资源

`plans/agent-os-ui/` 下包含定稿界面预览图（`v2_*.png`）、交互原型 `secondary_pages_prototype.html` 与品牌矢量图标
`lockbay_icon_dark.svg` / `lockbay_icon_light.svg`；当前代码事实以 `frontend/src/` 与 `crates/` 为准。
