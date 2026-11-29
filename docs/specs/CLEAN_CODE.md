# CLEAN_CODE.md — 零耦合与极简注释工程规范

本规范同时约束 `backend/`、`scripts/`（Python）与 `frontend/`（TypeScript）的所有代码。

## 1. 拒绝耦合：四条结构硬约束

### 1.1 严禁全局单例与隐式状态
- **禁止模块级可变实例**：严禁在 Python 模块顶层创建 `db = BlackboardDB()` 或 `runners = {}`，也严禁在 TypeScript 中导出可变全局状态单例。
- **显式生命周期与工厂注入（DI）**：后端统一由 `WorkspaceRegistry` 托管最多 8 个独立 `WorkspaceSession`，每个会话基于 `contextlib.AsyncExitStack` 管理自身数据库、事件总线、终端中心与编排器的生命周期（支持多仓挂载、焦点切换与按仓优雅关闭），在 `backend/main.py` lifespan 中挂载并通过 `__init__` 及 `api/deps.py` 窄接口 `Depends` 注入；前端 `services/` 采用无状态工厂模式（如 `createApiClient` / `createWsClient`），状态收敛于顶层自定义 Hook 并通过 Props 向下传递。

### 1.2 依赖倒置与回调解耦（Protocol & Callback）
- **核心层不感知传输层**：`backend/core/` 下的 `PtyRunner`、`TerminalHub`、`PolicyProxy` 严禁依赖 FastAPI 的 `WebSocket` 或 `Request` 对象。
- **统一异步文本回调契约**：核心模块通过构造或方法参数接收回调，异步输出与事件回调统一签名为 `Callable[[str], Awaitable[None]]`，确保核心模块在单元测试中可直接注入内存列表或异步队列验证。

### 1.3 窄接口传参（拒绝“上帝对象”）
- **只传所需最小字段**：函数与方法参数**含 `self` 在内不得超过 5 个**（超限时提炼冻结的值对象如 `OrchestratorConfig`）；若只需 `agent_id: str` 和 `cwd: Path`，严禁传入整个 `WorkspaceRegistry`、`WorkspaceSession`、`Orchestrator` 或 `Request` 对象。
- **不可变数据传递**：跨层传递的模型默认启用只读配置（Python `ConfigDict(frozen=True)`，TS `readonly` 属性与 Zod `.readonly()`）。

### 1.4 组合优于继承，量化限制文件与方法体量
- **严禁深层继承**：继承层级不得超过 1 层（仅允许继承 `BaseModel`、`StrEnum`、`Exception` 或 `Protocol`）。
- **物理体量红线（由 `backend/tests/test_architecture*.py` 与 `scripts/verify.py` 自动强检，覆盖 `backend/`、`scripts/`、`src-tauri/src/` 与 `frontend/src/`；`frontend/tests/` 测试文件不计入生产源码行数红线）**：
  - 单个 `.py`、`.ts`、`.tsx` 或 `.rs` 源文件不超过 **250 行**；
  - 单个类不超过 **5 个公开方法**（不以 `_` 开头的方法计入上限；生命周期方法 `__init__`、`__aenter__`、`__aexit__` 与 `@property` 只读属性豁免计数）；
  - 触及上限时必须按单一职责拆分为独立服务类或纯函数模块。

---

## 2. 拒绝繁重注释：用类型与命名自解释

### 2.1 绝对禁止的注释类型（发现即删除）
- **禁止复述代码行为（What 注释）**：严禁出现 `# 初始化数据库连接`、`// 发送 WebSocket 消息`、`# 返回任务列表` 这类把代码翻译成自然语言的注释。
- **禁止模板化 Docstring / JSDoc**：在已有完整 Type Hints 的情况下，**严禁**编写包含 `Args:`、`Returns:`、`@param`、`@returns` 的长篇注释；函数名与类型签名本身必须足以说明意图。
- **禁止分段装饰线与死代码**：严禁使用 `# ========` 分隔线，严禁在代码中保留被注释掉的旧代码或变更日期日志。

### 2.2 唯一允许保留的三类注释（Why 注释）
1. **解释非直观的底层平台差异或系统陷阱**：
   > 例：`# Windows Junction 必须先用 os.rmdir 拆指针，shutil.rmtree 直接调会递归清空主仓库依赖`
2. **解释外部协议或正则边界条件**：
   > 例：`# xterm.js 发送的 resize 控制帧以 JSON 文本传输，普通键盘输入封装在 input 控制帧中`
3. **模块顶部单行定位**（仅限复杂核心模块，严格控制在 1 行以内）：
   > 例：`"""基于 aiosqlite WAL 的多 Agent 并发任务看板与事务锁实现。"""`

### 2.3 用“提炼纯函数”替代“块注释”
- 当需要写注释解释某段逻辑在做什么时，直接将其提炼为一个命名精确的私有函数（如 `_is_path_within_workspace(target: Path, root: Path) -> bool`）。
