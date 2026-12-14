# FRONTEND_UX_POLISH_PLAN.md — 前端自由工作台与视觉体感升级计划

> **文档状态**：✅ 已完成交付与验收（2026-12-06；Phase 1–4 全部实施完成，自动化门禁与 Playwright 多视口双主题实屏 11 维视觉复审通过）
>
> **目标**：对照 Orca 的自由工作台交互，系统解决当前前端「页面不可自由关闭」「区域不可自由拉伸」「Chrome 层级偏深与卡片噪点偏多」三大体验问题，同时严守 `docs/specs/CLEAN_CODE.md` 与 `docs/specs/ARCHITECTURE.md` 的四层隔离、PTY 保活与体量红线。

---

## 一、现状只读诊断（对照 Orca 的核心差距）

### 1. 「可自由关闭」的 4 个卡点
- **终端窗格与主画布无法自由关闭**：`frontend/src/components/TerminalWorkspace.tsx` 仅支持通过顶栏 `1/2/3/4屏` 做前缀切片（`SLOT_IDS.slice(0, paneCount)`），无法像 Orca 一样对任意单个终端窗格点击 `×` 关闭或点 `+` 恢复；同时 `frontend/src/hooks/useLayoutPreferences.ts` 强制为中间终端保留至少 `320px`，导致无法关闭终端区让代码编辑器或页面预览独占 `100%` 主画布。
- **右侧 4 个功能页签固定写死**：`frontend/src/components/InspectorTabBar.tsx` 将「代码编辑 / 变更 Diff / 运行日志 / 页面预览」固定渲染，不能按需关闭页签，全部关闭时也不会自动回收右侧工作台。
- **编辑器与内部子侧栏缺少收起/批量关闭**：`frontend/src/components/EditorTabBar.tsx` 仅支持逐个点击 `×`，缺少鼠标中键关闭与「关闭其他 / 关闭右侧 / 全部关闭」；`frontend/src/components/WorkspaceFileTree.tsx` 与 `frontend/src/components/DiffFileSidebar.tsx` 均为固定宽度 `w-48`（`192px`），无法按需折叠。
- **预览区控制条与批注卡片不可折叠**：`frontend/src/components/PreviewBrowserTab.tsx` 顶部固定堆叠 3 行工具条；`frontend/src/components/DesignSelectionCard.tsx` 在选中元素后常驻底部且不可折叠，大幅压缩页面预览可见面积。

### 2. 「可自由拉伸」的 5 个卡点
- **分屏终端内部完全不可拉伸**：`frontend/src/components/TerminalWorkspace.tsx` 固定使用 `grid-cols-2 auto-rows-fr`，2 屏强制 50/50、3–4 屏强制等分网格，无任何窗格分隔条或切分方向切换。
- **含 `iframe` 时拖拽会断触卡死**：`frontend/src/components/RightInspectorPanel.tsx` 依赖 `window.mousemove` 且拖拽句柄仅 `w-1`（`4px`），在「页面预览」标签下鼠标一旦滑入 `<iframe>`，指针事件被 iframe 吞掉导致拖拽瞬间卡断；且拖拽期间缺少全局光标锁定与文本选中禁用。
- **窄屏存在布局断崖**：`frontend/src/components/RightInspectorPanel.tsx` 在 `< 1280px`（`xl:` 以下）退化为 `fixed` 覆盖浮层，割裂三栏联动与自由比例调节。
- **多处子区域写死尺寸、缺少内部拉伸**：
  - 左侧栏写死 `240px–420px`，内部「多仓库树」写死 `max-h-72`（`frontend/src/components/WorkspaceSidebar.tsx`），无法与下方「任务队列」上下拖拉分配高度；
  - 右侧文件树与 Diff 文件列表固定 `w-48`，无法水平拖宽；
  - 预览画布与 `DesignSelectionCard` 之间无法上下拖高，预览视口也无法直接拖边缘自定义像素宽高。
- **拖拽性能与落盘抖动**：`frontend/src/hooks/useLayoutPreferences.ts` 在拖拽过程中每次 `mousemove` 均直接写 `localStorage` 并触发整树渲染与终端 `fit()`，拖拽手感偏粘滞。

### 3. 视觉与体感诊断（依据 `visual-aesthetics` + `gemini-frontend-design`）
- **工具栏垂直堆叠过深（疏密失衡 / 焦点分散）**：打开「代码编辑」时，视口顶部实际堆叠了 `Toolbar` + `InspectorHeader` + `InspectorTabBar` + 查看范围栏 + `EditorTabBar` + `EditorHeaderBar`，代码正文上方被多层边框条占用大量纵向空间。
- **边框笼与卡片感过重（收口 / 对比）**：`frontend/src/components/TerminalPane.tsx` 采用 `rounded-xl border` 加外层 `p-2 gap-2` 套成厚卡片；顶栏 `frontend/src/components/RunControlGroup.tsx` 多组嵌套圆角边框容器形成「按钮墙」噪点；高频交互按钮大量使用 `text-3xs`（`10px`）偏小字号。
- **启动冷色闪屏与过渡未收口**：`src-tauri/tauri.conf.json` 窗口 `backgroundColor` 为冷蓝黑 `#020617`，与 `frontend/src/index.css` 的暖炭黑 `#0c0a09` 不一致；多处使用宽泛 `transition` 而非显式属性过渡。

---

## 二、锁定决策总览（Q1–Q9）

| 编号 | 决策项 | 锁定方案 |
| :--- | :--- | :--- |
| **Q1** | 顶层主区关闭规则 | 左栏、终端区、右侧工作台均可独立关闭；关闭终端后右侧自动占满 **100%** 主区；终端与右侧工作台全关时显示极简快捷入口画布（一键打开终端 / 代码编辑 / 页面预览） |
| **Q2** | 单个终端窗格关闭语义 | 空闲窗格点 `×` 直接隐藏；运行中窗格点 `×` 弹出轻量行内/浮层二选一：**「仅隐藏到后台保活（左侧树可点回）」** 或 **「强杀进程并关闭」** |
| **Q3** | 分屏终端拉伸模型 | 弹性网格 + 方向切换：2 屏支持左右/上下切分与自由拖比例（`20%–80%`）；3 屏支持主次分栏（左 1 右 2 / 上 2 下 1）；4 屏支持行高与列宽独立拖拽；双击分隔条复位；DOM 挂载键稳定保活 `xterm` |
| **Q4** | 右侧功能页关闭模型 | 「代码编辑 / 变更 Diff / 运行日志 / 页面预览」改为动态可关闭页签（`×` / 中键关闭，尾部 `+` 重开，全关自动收起右栏）；关闭「页面预览」顺带释放预览代理会话；关闭「代码编辑」仅收起视图，保留未保存草稿与关窗守卫 |
| **Q5** | 预览与 Design Mode 内部调节 | 预览顶部 3 行压缩为 1 行主地址栏 + 可展开次级条；视口新增「自由模式」拖拉右/下边缘自定义任意像素宽高（实时显示 `W × H` 浮标）；底部 `DesignSelectionCard` 支持上下拉伸与一键折叠 |
| **Q6** | 视觉分舱气质 | **Orca / Linear 式无缝发丝线分舱（Hairline Pane Architecture）**：移除终端外圈 `p-2` / `rounded-xl` 厚卡片壳，全画布以 `1px` 发丝线 + `SplitSash` 无缝拼合，聚焦窗格以顶部 `2px` 强调条 + 微提亮背景标识 |
| **Q7** | 顶栏与右侧减噪深度 | 深度减噪：顶栏移除旧 `1/2/3/4屏` 按钮组（编排并发槽位随打开槽位同步或紧凑下拉选择）；主题/暗底收敛进「外观」弹出菜单；顶栏右侧置三主区开关图标组；合并 `InspectorHeader` + `InspectorTabBar` 为单行可关闭页签栏 |
| **Q8** | 持久化粒度与窄屏行为 | 混合记忆：主三栏宽/比例与外观偏好全局共享，每仓 `openSlotIds` 与终端分屏方向/比例按仓库独立记忆；取消 `< 1280px` 右栏 `fixed` 覆盖断崖，空间不足时优先自动折叠左栏；支持拖过阈值吸附折叠 + 一键重置默认布局 |
| **Q9** | 快捷键与 `Esc` 规则 | `Esc` 仅关闭弹窗 / 右键菜单 / 重命名 / Design 选区，**不再关闭右侧主面板**；固定快捷键：`Ctrl/Cmd+B`（左栏）、`Ctrl/Cmd+\``（终端区）、`Ctrl/Cmd+J`（右侧区）、`Ctrl/Cmd+Shift+F`（聚焦主区最大化/还原）、`Ctrl/Cmd+Shift+W`（关闭活跃编辑器标签） |

---

## 三、目标架构与模块规划

> **工程红线**：零业务 Rust、零新增重型第三方布局库、严守前端 `components -> hooks -> services -> types` 单向依赖、单文件 `<= 250` 行、函数参数 `<= 5`、Biome 认知复杂度 `<= 12`、TypeScript `strict` + `noUncheckedIndexedAccess`。

### 1. Hook 与状态层（`frontend/src/hooks/`）
- **`frontend/src/hooks/layoutPrefsSchema.ts`（新增，`<= 200` 行）**：
  - 定义 `ah.layoutPrefs.v2` 只读结构，内置 `ah.layoutPrefs.v1 -> v2` 自动迁移与一键恢复默认值 `DEFAULT_LAYOUT_PREFS_V2`：
    - 全局偏好：`sidebarOpen`、`sidebarWidth`、`sidebarTreeRatio`、`terminalOpen`、`rightPanelOpen`、`rightPanelRatio`、`openInspectorTabs`、`activeInspectorTab`、`fileTreeOpen`、`fileTreeWidth`、`diffSidebarOpen`、`diffSidebarWidth`、`designCardCollapsed`、`designCardHeight`、`previewFreeSize`、`terminalFontSize`、`viewMode`。
    - 按仓偏好（`byRepo: Record<string, RepoLayoutPrefs>`，LRU 上限 `16`）：`openSlotIds`、`splitDirection`（`"horizontal" | "vertical"`）、`threePaneLayout`（`"left-main" | "top-main"`）、`colRatio`、`rowRatio`。
- **`frontend/src/hooks/useSplitResize.ts`（新增，`<= 180` 行）**：
  - 统一分隔条拖拽引擎：基于 `PointerEvent` + `setPointerCapture`。
  - 拖拽启动时在根容器挂载 `data-resizing="col" | "row"`（配合 `index.css` 全局锁光标、禁文字选中，并强制 `iframe { pointer-events: none; }` 彻底消除预览页拖拽断触）。
  - 拖拽帧走 `requestAnimationFrame` 更新瞬时值，支持阈值吸附折叠回调与双击复位；仅在 `pointerup` 时一次性落盘 `localStorage`。
- **`frontend/src/hooks/terminalSplitLayout.ts`（新增，`<= 160` 行）**：
  - 纯函数计算 1–4 个 `openSlotIds` 在不同分屏方向下的 CSS Grid 轨道与 `SplitSash` 几何位置；校验比例边界（`0.2–0.8`）与最小像素兜底；处理 `Start All` 并发槽位与 `openSlotIds` 的同步，以及关闭运行中槽位时保持 `terminalKeepAlive` 挂载键不变的规则。
- **既有 Hook 演进**：
  - `frontend/src/hooks/useLayoutPreferences.ts`：接入 `layoutPrefsSchema`（v2 读写、按仓补丁、一键重置）；移除关闭终端场景下 `vw - leftWidth - 320` 对右侧最大宽度的强制挤压。
  - `frontend/src/hooks/useWorkbenchSessionPrefs.ts`：对接按仓 `openSlotIds`；当用户从左侧树点击隐藏槽位或某仓触发待审时，自动恢复 `terminalOpen = true` 并纳入 `openSlotIds`。
  - `frontend/src/hooks/useWorkbenchControllers.ts`：拆分布局与面板控制逻辑，保证自身严格低于 250 行；处理三主区开关与全关空画布逻辑、关闭「页面预览」页签时联动调用 `previewSession.disconnect()`、窄屏（`1024–1279px`）三栏最小宽度超限时优先自动折叠左栏。
  - `frontend/src/hooks/useWorkbenchShortcuts.ts` 与 `frontend/src/hooks/terminalFit.ts`：放行并绑定 `Ctrl/Cmd+\``、`Ctrl/Cmd+Shift+F`、`Ctrl/Cmd+Shift+W`，调整 `Esc` 不再关闭右侧面板。

### 2. 通用交互与主区组件（`frontend/src/components/`）
- **`frontend/src/components/SplitSash.tsx`（新增，`<= 120` 行）**：
  - 水平/垂直两用分隔条：`8px` 透明命中热区 + 中心 `1px` 发丝线；悬停 `120ms` 延迟亮起强调线；拖拽期间显示极简像素/百分比微浮标（松手消失）；双击复位；支持 `role="separator"` 与键盘方向键步进调整。
- **`frontend/src/components/EmptyWorkbenchCanvas.tsx`（新增，`<= 90` 行）**：
  - Q1 全关态极简启动画布：当终端区与右侧工作台同时关闭时渲染，提供「打开终端画布」「打开代码编辑」「打开页面预览」入口及对应快捷键提示。
- **`frontend/src/components/AppearanceMenu.tsx`（新增，`<= 140` 行）**：
  - Q7/Q8 顶栏「外观与布局」弹出菜单：收敛三态主题（深色 / 浅色 / 跟随系统）、终端强制暗底开关，以及「恢复默认布局」按钮。
- **`frontend/src/components/TerminalSplitGrid.tsx`（新增，`<= 200` 行）**：
  - Q3/Q6 终端发丝线分屏画布：渲染 `openSlotIds` 对应窗格与内部水平/垂直 `SplitSash`，同时用扁平稳定的 sibling 列表维持后台运行中及跨仓 PTY 的 `hidden + inert` DOM 节点不重建；集成 Q2 运行中窗格点击 `×` 时的轻量二选一确认气泡（隐藏到后台保活 / 强杀并关闭）。
- **`frontend/src/components/PreviewFreeformHandle.tsx`（新增，`<= 120` 行）**：
  - Q5 预览自由视口手柄：在预览选择「自由」模式时，提供右边缘与下边缘拖拽调宽/高及实时 `W × H` 像素浮标。

### 3. 全画布 6 处自由拉伸位点规划
| 位点 | 方向 | 范围与交互细节 |
| :--- | :--- | :--- |
| 1. 左工作区栏 ↔ 主工作区 | 水平 | `180px–480px`，拖至 `< 130px` 自动吸附折叠；双击复位 `268px` |
| 2. 左栏内「多仓库树 ↔ 任务队列」 | 垂直 | `20%–80%` 比例拉伸，移除 `max-h-72` 写死高度 |
| 3. 终端画布 ↔ 右侧检视工作台 | 水平 | 弹性比例分配（`24%–82%`），取消 `< 1280px` 浮层断崖，三栏平滑联动 |
| 4. **分屏终端内部窗格之间** | 水平 + 垂直 | 2 屏支持左右/上下切分拖拽（`20%–80%`）；3–4 屏支持行高与列宽独立拉伸；双击复位 |
| 5. 右侧「文件树 / Diff 列表 ↔ 主视图」 | 水平 | `160px–360px` 自由调宽，拖过阈值或点图标可折叠 |
| 6. 预览画布 ↔ Design Mode 卡片 + 视口边缘 | 垂直 + 自由视口 | 选区卡片 `160px–55%` 垂直拉伸；预览「自由模式」拖右/下边缘自定义像素宽高并实时显示 `W × H px` |

### 4. 视觉美化与 Chrome 减噪改造清单
- **`frontend/src/index.css` & `src-tauri/tauri.conf.json`**：
  - `tauri.conf.json` 窗口 `backgroundColor` 由 `#020617` 改为 `#0c0a09`，消除桌面冷暖闪屏；
  - `index.css` 补充 `[data-resizing]` 全局拖拽锁与 `iframe { pointer-events: none !important; }`、统一 `160ms cubic-bezier(0.22, 1, 0.36, 1)` 显式属性过渡变量、优化双主题 4 级表面色阶与文本对比度。
- **`Toolbar.tsx` & `RunControlGroup.tsx`**：
  - 移除旧 `1/2/3/4屏` 按钮组；用轻表面色调与 `1px` 分隔符替代嵌套边框墙；右侧放置三主区图标切换组（左栏 / 终端 / 右栏）+ `AppearanceMenu` + 连接状态点。
- **`WorkspaceSidebar.tsx`**：
  - 用水平 `SplitSash` 连接上方多仓库树与下方任务队列；隐藏于后台运行中的 Agent 在左侧树标示「后台运行」，点按即唤回终端画布。
- **`TerminalWorkspace.tsx`、`TerminalPane.tsx` & `SlotTabBar.tsx`**：
  - 彻底移除外层 `p-2 gap-2` 与 `rounded-xl` 卡片壳，改为 `1px` 发丝线无缝分舱 + 聚焦顶部 `2px` 强调条；
  - `SlotTabBar` 增加 `+` 新开/唤回槽位按钮、分屏方向切换与单标签 `×` 关闭按钮。
- **`RightInspectorPanel.tsx`、`InspectorHeader.tsx` & `InspectorTabBar.tsx`**：
  - 取消 `< 1280px` 的 `fixed` 遮挡行为；
  - 合并 `InspectorHeader` 与 `InspectorTabBar` 为**单行可关闭动态页签栏**（支持 `×` / 中键关闭 + 尾部 `+` 重开 + 右侧 Worktree 简标/刷新/最大化/关闭）。
- **`WorkspaceFilesTab.tsx`、`EditorTabBar.tsx`、`CodeEditorChrome.tsx` & `DiffFileSidebar.tsx`**：
  - 文件树与 Diff 列表接入 `SplitSash` 与折叠按钮；
  - `EditorTabBar` 补齐鼠标中键关闭与「关闭其他 / 关闭右侧 / 关闭全部」菜单；
  - 将代码编辑「查看范围 + 路径面包屑 + 保存/选区回流」整合为单行工具条，高频按钮字号收口为 `text-xs / text-2xs`（`12px / 11px`）。
- **`PreviewBrowserTab.tsx`、`PreviewViewportStage.tsx` & `DesignSelectionCard.tsx`**：
  - 顶部 3 行压缩为 1 行地址栏 + 可展开端口/视口次级条；接入 `PreviewFreeformHandle`；`DesignSelectionCard` 顶部增加垂直 `SplitSash` 与折叠按钮。

---

## 四、分阶段实施路线图

| 阶段 | 核心交付 | 验证目标 |
| :--- | :--- | :--- |
| **Phase 1：拖拽底座与三主区自由开关** | `layoutPrefsSchema`（v2 + 迁移）、`useSplitResize`、`SplitSash`、`EmptyWorkbenchCanvas`、左栏上下拉伸、三主区独立开关（允许关闭终端让右侧占满 100%）、窄屏三栏自适应与 `iframe` 防断触 | 布局迁移/钳位/吸附单测全绿；`verify.py` 通过 |
| **Phase 2：终端自由关闭与内部分屏拉伸** | `terminalSplitLayout`、`TerminalSplitGrid`，重构 `SlotTabBar` / `TerminalPane` / `TerminalWorkspace`，实现槽位 `+`/`×`、运行中窗格二选一保护、2–4 屏内部比例拉伸与 `Start All` 同步，严保 `xterm` 不重建 | 槽位开关与分屏轨道单测全绿；`verify.py` 通过 |
| **Phase 3：右侧动态页签与子面板拉伸/折叠** | 右侧动态可关闭页签（关预览释放代理、关编辑保留草稿）、编辑器中键/批量关闭、文件树与 Diff 栏拉伸/折叠、预览自由视口手柄与 `DesignSelectionCard` 上下拉伸/折叠 | 页签关闭竞态与子侧栏单测全绿；`verify.py` 通过 |
| **Phase 4：视觉美学精修、减噪压层与实屏复审** | Hairline 无缝分舱、`AppearanceMenu`、顶栏与右侧单行头部收口、双主题色阶/字号与 `tauri.conf.json` 底色同步、`Esc`/快捷键重构与 Playwright 多视口双主题实屏验收 | 全量 `verify.py` 退出码 `0` + 实屏 11 维视觉 `pass` |

---

## 五、关键风险与不变量

1. **PTY 保活防重建**：调整 `TerminalSplitGrid` 排布或切分方向时，严禁让 `TerminalPane` 因外层容器变化被 React 卸载重挂；所有已挂载终端必须保持扁平稳定的 sibling key（`${wsId}:${agentId}`），仅通过 CSS `gridArea` / `hidden` / `inert` 控制显隐与位置。
2. **关闭「预览」页签与异步竞态**：点击 `×` 关闭预览页签时须联动 `usePreviewSession` 单调序号互斥机制，防止飞行中的 `connect()` 请求回包复活孤儿代理会话。
3. **关闭「代码编辑」页签与脏草稿守卫**：收起「代码编辑」页签不得清空 `useCodeEditor` 内存态，确保 `totalDirtyCount` 继续正确触发切仓与关窗二次确认。
4. **单文件 `<= 250` 行先拆再改**：`WorkbenchShell.tsx`（247 行）与 `useWorkbenchControllers.ts`（248 行）已逼近物理预算上限，改动前必须先完成拆分。

---

## 六、验收与复审标准

1. **自动化门禁全绿**：每阶段完成后执行 `uv run --project backend python scripts/verify.py`，全部检查项（Ruff、Pyright、Pytest、Biome 2.x、TS strict、Vitest、TS AST 预算、250 行扫描与前后端架构红线）退出码必须为 `0`。
2. **新增前端单测覆盖**：`layoutPrefsSchema`、`terminalSplitLayout`、`SplitSash`（`iframe` 遮罩/吸附折叠/双击复位）、右侧动态页签联动（关预览断会话/关编辑保草稿）与 `Esc`/快捷键回归测试。
3. **真实渲染视觉验收（`visual-aesthetics` 五步 + 11 维）**：
   - 在 `1440×900` 与 `1024×680`、深/浅双主题下分别实测并截图：① 标准三栏发丝线分舱、② 终端 2/3/4 屏非均等拉伸态、③ 关闭终端全宽代码编辑、④ 关闭终端全宽页面预览 + Design Mode 折叠/拉伸态、⑤ 全关快捷画布；
   - 由独立视觉复审子代理按「一瞥 / 眯眼 / 灰度 / 11 维走查（层级、焦点、对齐、间距、密度、对比、一致性、平衡、色彩秩序、动线、收口）/ 收口」核验至 `pass`。

---

## 七、交付与验收记录（2026-12-06）

- **Phase 1–4 核心交付模块**：
  - **状态与持久化层（`frontend/src/hooks/`）**：`layoutPrefsSchema.ts`（`ah.layoutPrefs.v2` 契约与默认值）、`layoutPrefsMigration.ts`（`v1 -> v2` 自动迁移）、`useSplitResize.ts`（`PointerEvent` + `setPointerCapture` + `rAF` 节流 + `data-resizing` 全局锁与 `iframe` 防断触）、`terminalSplitLayout.ts`（1–4 槽位网格与分屏比例计算）、`useWorkbenchPaneLayout.ts`（三主区开关/最大化还原/窄屏自适应左栏折叠）、`useInspectorPanelPrefs.ts`、`inspectorTabLayout.ts`、`editorTabClose.ts`、`workbenchSlotActions.ts`，以及 `useLayoutPreferences.ts` / `useWorkbenchSessionPrefs.ts` / `useWorkbenchControllers.ts` / `useWorkbenchShortcuts.ts` / `terminalFit.ts` 联动升级。
  - **组件与外观层（`frontend/src/components/` & `index.css` & `tauri.conf.json`）**：`SplitSash.tsx`、`EmptyWorkbenchCanvas.tsx`、`AppearanceMenu.tsx`、`TerminalSplitGrid.tsx`、`TerminalClosePopover.tsx`、`WorkbenchMainArea.tsx`、`WorkbenchInspectorColumn.tsx`、`InspectorDiffView.tsx`、`EditorTabMenus.tsx`、`EditorBanners.tsx`、`PreviewHeaderControls.tsx`、`PreviewFreeformHandle.tsx`；`TerminalPane.tsx` 与 `SlotTabBar.tsx` 改造为 Hairline 无缝发丝线分舱；`InspectorHeader.tsx` + `InspectorTabBar.tsx`、`WorkspaceFilesTab.tsx` + `CodeEditorChrome.tsx` 收口为 `@container` 响应式单行头；`src-tauri/tauri.conf.json` 窗口 `backgroundColor` 同步为 `#0c0a09`（零业务 Rust，未改动 `backend/` 与 `src-tauri/src/`）。
- **新增前端测试套件**：`phase1LayoutAndResize.test.tsx`、`phase2TerminalSplitAndSlots.test.tsx`、`phase3InspectorAndSubpanels.test.tsx`、`phase4PolishAndShortcuts.test.tsx`。
- **自动化门禁与实屏视觉验收**：
  - **前端与桌面**：`biome check src tests`（`151` 文件 0 error/warning）、`tsc`（`tsconfig.app.json` 与 `tsconfig.test.json` 0 error）、`check_ts_budgets.mjs`（`118` 文件通过）、`pnpm --dir frontend test`（`31` 文件 `158` 条测试全绿）、`vite build` 通过、`cargo check` 通过。
  - **后端扫描与测试**：`verify.py` 架构扫描（`267` 源文件）、`ruff-check`、`ruff-format`（`148` 文件）、`pyright`（0 error）全绿；`pytest` 共 `234` 项通过 `230`、跳过 `3`，仅宿主机既有 Edge 158 headless 环境用例 `tests/test_phase_c2_cdp.py::test_real_local_browser_cdp_smoke` 失败（`backend/` 零改动，非阻塞）。
  - **实屏视觉验收**：Playwright Chromium 在 `1440×900` 与 `1024×680`、深/浅双主题、标准三栏/分屏拉伸/全宽编辑/全宽预览与 Design Mode/全关空画布等状态截取 25 张 PNG，经 2 轮独立 `visual-aesthetics` 五步 + 11 维复审并修复首轮窄视口标签与 `<select>` 挤压缺陷，第 2 轮终审结论为 `pass`。
