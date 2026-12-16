# Lockbay 本地配置手册

## 安装与启动

安装 Rust 1.100.0、Node 22.12+、pnpm 12.6.0、Git 2.38+、Python 3.12+，执行 `pnpm --dir frontend install --frozen-lockfile`。桌面运行 `python scripts/dev.py`，浏览器调试运行 `python scripts/dev.py --web-only`。生产构建见[根说明](../../README.md)。

## 数据目录和优先级

守护进程 `--host/--port/--workspace/--data-dir` 优先于对应非空 `LOCKBAY_HOST/PORT/WORKSPACE/DATA_DIR`，再回退 `HARNESS_*`，默认 `127.0.0.1`、`18420`、`.`、`~/.lockbay`（Windows `%USERPROFILE%\.lockbay`）。仅接受本机，显式目录跳过默认旧目录导入；使用独立私有目录，不要指定仓库、共享目录或用户主目录。`--ephemeral-parent-pid` 用于测试回收。

CLI `--api-url` 优先于 `LOCKBAY_API_URL`、`HARNESS_API_URL`、`http://127.0.0.1:18420`。非空 `LOCKBAY_TOKEN` 覆盖文件；文件目录按 `--data-dir`、`LOCKBAY_DATA_DIR`、`HARNESS_DATA_DIR`、默认目录取值。前端先读 `VITE_LOCKBAY_API_URL`，再读 `VITE_HARNESS_API_URL`，令牌仅驻内存。

## TOML v1

在最终数据目录按需创建以下 UTF-8 文件，重启生效。无环境变量或 CLI 覆盖这些字段。文件可省略，存在时 `version=1` 必填，每份最多 64 KiB。拒绝链接、重解析点、未知键、凭证字段、错误版本和重复 ID。每类最多 64 项。ID 为 1–64 位 ASCII 字母数字、下划线或连字符，首字符为字母数字，排除 Windows 保留设备名，忽略大小写判重。

`config.toml`：`memory_enabled` 默认 false，下例显式开启。两个数组默认空，项内仅 `enabled` 可省略（默认 false）。`mcp_servers` 仅支持 `stdio` 声明登记（`DECLARED`，不启动服务）；可运行托管定义见下文 `mcp.d`。仅支持 `discover` 预览，UTC 每日 `M H * * *`，分钟 0–59、小时 0–23，十进制无前导零。

```toml
version = 1
memory_enabled = true
[[mcp_servers]]
id = "notes"
transport = "stdio"
[[schedules]]
id = "daily"
cron = "30 8 * * *"
action = "discover"
enabled = true
```

`policy.toml`：`memory_max_bytes` 是 UTF-8 字节上限，1–2048，默认 2048。不能放宽鉴权、命令策略或沙箱。

```toml
version = 1
memory_max_bytes = 1024
```

`agents.d/reviewer.toml`：文件主干为档案 ID，不能覆盖内置预设（包括 shell 和 custom）。`preset_id` 必填，仅可选 `claude`、`codex`、`gemini`；无档案时只发现这三款。目录仅放档案，不填命令、环境变量或路径。

```toml
version = 1
preset_id = "codex"
```

## 共享 Skills 与 MCP Hub

Agent OS 的共享能力位于数据目录与工作区局部目录，均拒绝符号链接 / 重解析点，单技能原始 UTF-8 整文件上限 32 KiB（含 front matter 或 TOML 包装）、每层最多 64 项。

- **Skills 三层加载**（同名按 `Project > User > Builtin` 生效）：内置 `lockbay.kernel` / `lockbay.verify` / `lockbay.diff`；用户层 `~/.lockbay/skills.d/<id>.toml` 或 `~/.lockbay/skills.d/<id>/SKILL.md`；项目层 `<repo>/.lockbay/skills/<id>/SKILL.md`。TOML 技能要求 `version = 1` 且 `name / trigger_summary / body` 非空，Markdown 技能要求正文非空。Goal 启动时写入含 `version` 与 `skills`（条目含 `id / name / trigger_summary / scope`）的 JSON 索引 `.lockbay/runtime/<goal_id>/skills-index.json` 并通过 `LOCKBAY_SKILLS_INDEX` 注入轻量索引，按需读取正文：`GET /api/workspaces/{ws_id}/skills`、`GET /api/workspaces/{ws_id}/skills/{skill_id}`（HTTP 侧按请求重新加载注册表），或进程内 `lockbay kernel skill read <id>`。
- **MCP Hub 托管定义**：在 `~/.lockbay/mcp.d/<id>.toml` 放置 `version = 1` 的 stdio 服务配置（单文件最多 64 KiB，最多 64 个服务）。字段：`version`（必填 1）、`enabled`（默认 `true`）、`command`、`args`、`read_only`（默认 `false`）、`read_only_tools`（显式列出已验证无副作用的工具名白名单）、`idle_timeout_secs`（1–3600，默认 300）、`call_timeout_secs`（1–300，默认 30）。同一 ID 的 `config.toml` 声明会被 `mcp.d` 定义覆盖。
- **只读判定**：工具是否只读按 `read_only || read_only_tools.contains(tool_name)` 判定；`read_only = true` 会将整台服务的所有工具标为只读，无论其实际副作用如何，不能靠它阻止写入。仅对本机受信命令配置服务，保持 `read_only = false`，并把已核验无副作用的单个工具名放入 `read_only_tools`，`MCP_RO` 角色的调用据此放行。
- **只读快照与显式探测**：`GET /api/mcp/hub/servers`、`GET /api/mcp/hub/servers/{id}/tools` 仅返回连接池与工具快照，不启动服务；`POST /api/mcp/hub/servers/{id}/probe` 才显式探测；进程内可调用 `lockbay kernel mcp list --server <id>` / `lockbay kernel mcp call --server <id> --tool <name>`。`config.toml` 中仅登记（未在 `mcp.d` 定义）的服务保持 `DECLARED`。

```text
version = 1
command = "/opt/trusted-bin/example-mcp-server"  # 替换为本机受信可执行文件绝对路径
args = []
read_only = false
read_only_tools = ["list_items", "get_item"]
idle_timeout_secs = 300
call_timeout_secs = 30
```

## 鉴权与使用

`daemon.lock` 单实例锁成功后，启动轮换 `daemon.token`（Unix 0600，Windows 当前用户 ACL）。不要复制到日志、URL 或浏览器存储。WS 使用受保护的 `POST /api/auth/ws-ticket` 换 30 秒单次票据。`lockbay health` 查看服务，`lockbay workspaces` 列工作区，`lockbay discover` 输出 [API](../specs/API.md) 的 agents JSON。全部未安装也返回 0；用法错误 2，其余失败 1，错误写 stderr。

PowerShell 7 默认目录示例，先应用上述配置。只使用非敏感样例文本。持有令牌的本机客户端均可读写，手录不自动发送到模型。

```powershell
$base = 'http://127.0.0.1:18420/api'
$headers = @{'X-Lockbay-Client'='desktop-ui'; Authorization='Bearer ' + (Get-Content -Raw "$HOME/.lockbay/daemon.token").Trim()}
Invoke-RestMethod "$base/mcp/servers" -Headers $headers
Invoke-RestMethod "$base/schedules/jobs" -Headers $headers
$item = Invoke-RestMethod "$base/memory/records" -Headers $headers -Method Post -ContentType 'application/json' -Body '{"text":"local note"}'
Invoke-RestMethod "$base/memory/records?limit=1" -Headers $headers
Invoke-RestMethod "$base/memory/records/$($item.id)" -Headers $headers -Method Delete
Remove-Variable headers
```

预期看到 `DECLARED`、`PREVIEW`、一页记录及 `deleted=true`。记忆开启后收紧目录和 `memory.db`（含 WAL、SHM）权限，不加密，不保证删除后物理擦除。凭证格式过滤不能识别所有秘密。

## 调度任务执行预算

启动调度时，`task_timeout_sec`（默认 900 秒）限制任务全部 PTY 执行时间，含验证；`verify_timeout_sec`（默认 300 秒）另限其中验证用时。两项均须大于 0 且不超过 86400 秒。仅调度任务适用，不改变手动终端的超时。排队和工作树准备不计时。首个待审批请求暂停执行计时，最后一个请求解决后恢复。审批期间仍结算实际用量。内置 CLI 默认缺少可信用量来源，终端输出不参与计费。

同一任务的自动修复与手动重试共用已用时间。调度器每累计约 250 毫秒执行时间，将总用时与验证用时作为绝对值写回工作区任务库。暂停等待审批后，监控循环会保存剩余用时，每段 PTY 结束时也会写回。daemon 异常退出后，重开工作区仍将中断任务标记为失败。重试从最后一次成功写入的累计值继续扣减，重复恢复和停机时间不增加用量。

250 毫秒是写入间隔目标。进程启动、监控轮询、系统调度和存储阻塞都可能扩大尚未写入的时间窗口。每次异常中断都可能损失这个窗口内的用时，真实断电还受 SQLite WAL 和磁盘持久化影响。升级前无记录的用时无法追溯。重新调度时用新配置减去已用时间。达到任一上限后停止并回收该任务进程树，任务显示 `FAILED` 和 `Task budget exhausted`，不自动重试。手动重试时若仍无余额，不启动进程。失败工作树沿用原有查看和清理流程。

## 调度任务 Token 和费用

创建任务时可传 `usage_limits`。以下仅为测试数值，省略任一项就不限制该项。费用使用提供方实扣币种的整数最小单位。不同币种分开累计，不换汇、不按 Token 估价。限额在创建时确定，重试沿用原限额与账本。

```json
{"title":"sample","prompt":"sample","usage_limits":{"tokens":10,"cost":{"currency":"USD","minor":7}}}
```

**接入前**，确认本地受信网关能独占该执行器及验证命令的模型调用，验证任务归属，逐请求获取所需实报。网关只为已经确认的运行配置发心跳，必须在每次调用前取得 daemon 的准入响应，失联时停止转发。普通 CLI 直连、手动终端和自由文本日志无法提供这种保证。daemon 不代理网络流量，不能阻止绕开网关的独立外部请求。单次已获准请求可能超出余额，要求零超支时还需提供方在调用前强制限制。

**启动**时由可信本地启动器生成 32 个随机字节，以 64 位十六进制 ASCII 通过私有标准输入管道交给 `lockbayd --meter-key-stdin`，写完即关闭。只把同一凭据交给受信网关，不传入命令行、环境、工作区、前端或 PTY。每次启动轮换，桌面令牌不能上报。默认不开启此入口的写入权限。详见[网关协议和查账接口](../specs/API.md)。

**缺测与恢复**。没有用量限额时按原执行时间预算运行，未上报显示 `tokens=null`、`costs={}`。设限后，任务可占用调度槽等待网关，未通过能力校验时不会启动 PTY。心跳有效期 5 秒。每个任务在已限维度结清前不准入下一笔，部分结算缺项立即告警，尚无回报的在途请求满 5 秒告警。心跳失效或来源不匹配也会暂停并输出固定告警 `Trusted usage unavailable; new calls paused`。已启动进程继续计时，仍可拒绝审批、停止并查账。暂停时先核对网关、尝试编号、运行配置指纹和币种，再用同一请求 ID 补报实际缺项并恢复心跳。不可用估算值或未核实的零填补。若记录冲突，保留原值并人工核对。

**持久化**。工作区 `blackboard.db` 首次打开时创建 `meter_limits` 和 `meter_requests`，不回填历史用量。请求 ID 仅使用不含身份与凭据的不透明标识。重启后重新握手，未结算记录可按原任务补报。新尝试仍受旧账约束。任一限额达到或超出时回收所属进程，任务为 `FAILED`，摘要 `Task budget exhausted`，不自动重试。已限维度未结清时不能删除任务，删除成功会清除该任务账本。备份与回退须包含 SQLite 伴随文件，旧版本不执行新限额。

## 长期密钥和受管网关

长期提供方密钥和网关引导密钥仅供本机受信网关使用。`daemon.token`、WebSocket 票据和每次启动新生成的短期计量密钥沿用已有通道。默认关闭长期密钥功能。已有独立计量网关仍可按上一节运行。需要托管时，可信启动器必须同时传 `--managed-gateway --meter-key-stdin`，未握手时只允许补账。不要通过删掉托管参数来处理故障。

可信启动器在工作区之外加载受保护的 `scripts/lockbay_credentials.py` 和 `scripts/lockbay_gateway.py`，使用 Python 3.12+ 标准库。每个 daemon 对应一个 `ManagedGateway`。实例 UUID 由启动器首次生成，绑定到该用户的独立数据目录，重启沿用。仅将实例和版本 UUID 作为非秘密元数据保存在受保护的启动器状态中。不要从仓库、PTY、浏览器或用户提供的请求选择凭据目标。桌面和无头使用同一 `Store` 接口。

|运行方式|接入约定|
|---|---|
|Windows 桌面|由可信桌面启动器显式调用 `open_store(instance, 'system', desktop=True)`。Windows Credential Manager 在当前用户下按 `Lockbay/<实例 UUID hex>/<provider 或 gateway-bootstrap>/<版本 UUID hex>` 存两个通用凭据，仅在本机持久化。`inject(stream)` 新建随机版本并读回核对，`read(version)` 按完整名称读取，`revoke(version)` 按名移除两项。不会列举凭据。|
|Linux 和 macOS|`system` 返回 `unsupported`。Secret Service 和 Keychain 后端尚未实现。|
|无头和 CI|默认 `disabled`。仅允许显式 `open_store(instance, 'pipe')`，由可信父进程或受管服务通过单独的私有匿名管道调用 `inject(stream)`。仅保留进程内版本，重启后重新注入。禁止降级到文件、环境变量或命令行。|

两种模式的 `inject` 都接收二进制管道读端。依次写提供方密钥、LF、引导密钥、LF 后关闭写端。每项限制为 16–2560 字节的可见 ASCII，二者必须不同。不得与短期凭据复用。接收方检查管道类型及格式，匿名性、端点权限和作者身份由启动器保证。不要使用共享命名管道、终端输入、Shell 历史或打开调试日志。Python 进程内存无法保证所有副本物理擦除。

### 网关驱动与轮换

以下调用由受信启动器完成。传入的 `driver` 对接获准的提供方、网关身份验证和持久回执库。仓库回环只使用本地合成提供方。生产接入前需单独核验实际提供方认证、撤销接口和独占转发。

```python
from scripts.lockbay_credentials import open_store
from scripts.lockbay_gateway import ManagedGateway, Meter

store = open_store(instance, 'pipe')
version = store.inject(private_reader)
gateway = ManagedGateway(Meter(port, meter_key), driver, store)
gateway.start(version)
```

1. `Meter` 的端口来自本机 daemon，`meter_key` 是前述私有 stdin 的 64 位小写十六进制短期密钥。`start` 也可通过构造函数的 `store` 参数接受延迟打开的无参工厂。`driver.validate(keys)` 需同时验证引导身份和提供方权限，明确返回 `True` 才会握手。只在 `driver.replay(gateway.settle)` 完全对账并返回 `True` 后激活。首次注入或启动失败立即保持停用，只报告错误分类。
2. 为 `(workspace_id, task_id)` 调用 `gateway.heartbeat(target, attempt=..., tokens=..., currency=..., runner_sha256=...)`，建议独立线程每秒续约。每笔使用 `gateway.forward(target, attempt, request_id, payload)`。心跳和准入前均重新读取、比对并校验密钥。`driver.call(provider, target, request_id, payload)` 仅在准入有效时执行一次，须先持久保存实报再返回含原 `request_id` 的回执字典。结算成功后调用 `driver.confirm(target, request_id)`。`False` 或异常均禁止盲目重发模型请求。
3. `gateway.rotate(provision, restart)` 先暂停整个实例并清空心跳，最多等待 30 秒排空在途请求。`driver.save()` 确认待结算回执已持久化后返回 `True`。`provision()` 从新私有管道注入两把新密钥，记录候选版本并返回 UUID。验证通过后由 `restart()` 停止原 daemon、启动同数据目录的受管实例并返回新 `Meter`。重启会影响全部工作区，预先安排停机和任务收尾。
4. 新握手成功后，`driver.revoke(old_version)` 需在上游确认旧版本已撤销并返回 `True`，随后移除本地旧版本。`driver.replay(settle)` 按原工作区、任务和请求 ID 重投未确认实报，仅在全部核对一致后返回 `True`。再次校验新版本，通过才激活并返回新版本 UUID。更新启动器状态并为运行中的尝试重新发送心跳。
5. 任一步失败保持暂停。告警如 `lockbay: gateway paused missing` 仅含分类。驱动也须禁记凭据、请求体、原始异常和调试跟踪。可拒绝审批、停止、查账和补交实报。断连时网关立即停转，daemon 依靠 5 秒租约失效。人工核对在途 ID、上游撤销状态和候选版本，清理不再需要的版本。若进程中断，先按启动器记录恢复未完成的撤销和对账，再以全新短期密钥重启。禁止用旧版本自动重试。删除 Windows 条目不会替代上游撤销。

### Windows 受信启动器的持久轮换

仅在显式启用 Windows 桌面托管的受信进程内加载 `scripts/lockbay_launcher.py`。默认桌面启动和无头管道均不变。`private_dir` 是工作区之外、仅当前用户可写的独立本机目录，父目录和各级路径必须受保护，不能由任务指定。首次使用前核查继承 ACL。`owner.lock` 排除第二个协调器。保持锁直到停止所有网关线程并关闭 daemon。下面的 `launch_managed` 由受信宿主提供，每次先确认上代退出，再启动同数据目录的受管 daemon 并返回全新 `Meter`。

```python
from scripts.lockbay_launcher import coordinator

with coordinator(private_dir, driver, create=first_install) as launcher:
    gateway = launcher.start(launch_managed(), initial=initial_pipe if first_install else None)
    # 在生命周期内使用 gateway.heartbeat 和 gateway.forward。
    # 显式轮换时调用 launcher.rotate(new_private_pipe, launch_managed)。
```

`create=True` 只用于首次新建目录。后续启动使用默认 `False`，不得在打开失败时自动重建。`launcher.db` 的 `state` 行保存实例 UUID、当前与候选版本 UUID、阶段。`pending` 以工作区和请求 ID 为键，仅保存任务 ID 与 Token、币种、最小货币单位实报。该库与驱动回执库须单独保护和保全，不能随任务库降版。不得把密钥、请求体、用户文本放入 ID。状态文件绝不能作为准入凭证，始终需要新握手。启动错误保持暂停，核查文件权限、原件与驱动回执后重启，勿手改阶段。

每次打开状态库先执行 SQLite 完整性检查，并验证仅有预期的 `state` 与 `pending` 表、列结构和唯一状态行。截断、损坏、表缺失或未知结构都会暂停启动，仅输出 `state` 分类，不自动初始化或删除凭据。先保留数据库原件和凭据版本，再从受保护备份恢复或人工核对。

|中断时阶段|下次显式启动的处理|
|---|---|
|`empty`|未配置，使用 `initial` 私有管道完成首次注入。|
|`saved`、`active`|保留当前版本，重新校验、握手、对账后激活。`active` 仅记录上次成功激活。|
|`reserved`|版本 UUID 在首项凭据写入前提交。尚未开始切换，先确认候选已撤销或未发行，按名清理候选两项，再校验原版本。首次注入未完成时需要重新注入。|
|`switch`、`revoke`|已决定切换。校验候选、重新握手并确认上游撤销旧版本。无确认则保留两个版本和未结算回执，暂停准入。|
|`remove`、`replay`|已确认撤销时幂等删除本地旧版本，再以候选为当前版本。按原工作区、任务、请求 ID 重投待结算实报，驱动确认成功后清除本地待办。全部核对通过后激活。|

驱动必须持久绑定版本和上游身份，`revoke` 可重复确认撤销，`confirm` 可重复确认同一实报，出错抛异常。`call` 返回前必须持久化实报。协调器镜像返回的实报，驱动 `replay` 还须覆盖调用后未返回、回执未镜像及上游结果未知的请求。无法查清时返回 `False`，禁止重复转发。演练使用 `python -B tests/loopback/current_launcher.py`，仅限受信 Windows 测试账户。

### 子进程环境

执行、验证、手动 PTY、预览浏览器及 daemon 启动的 Git 只继承 `crates/lockbay-runtime/src/child_env.rs` 中列出的系统路径、区域设置、工具路径和离线控制等变量。PTY 另注入本次运行的 Hook 和任务上下文。自定义变量、提供方令牌、控制令牌、代理、SSH Agent 和凭据助手变量默认被隔离。需要自定义路径时核查白名单。不要把密钥放在允许的变量值、命令或提示中。环境过滤无法隔离同用户可读的文件、凭据库或网络连接，仍需可信工作区及操作系统权限边界。

## 审批审计

守护进程在专用数据目录创建独立的 `audit.db`，与个人记忆开关无关。仅存 UTC Unix 毫秒、随机事件与关联 UUID、动作类别、结果、原因码、复用范围。审批请求、决定和同任务复用以关联 ID 串联，停止单独记录。重启后可关联已有记录，不恢复授权。审计记录描述审批决定，不代表命令执行成功。

启动、每次写入及运行中每分钟清理满 7 天的记录。停机或存储故障期间清理可能延迟；恢复后重新清理。库文件受本地权限保护，不提供加密或物理擦除保证。`audit.db` 写入连接设置 500 毫秒 SQLite `busy_timeout`（`crates/lockbay-store/src/audit.rs`），允许在线只读热备快照短暂持锁完成而不丢审计事件；若遇持续写锁或存储故障，标准错误输出固定告警，新增批准快速失败并返回 409，保留请求供重试或拒绝，Hook 和调度复用均不放行。拒绝、取消和停止仍生效，故障期间未写入的事件不补记。检查专用目录权限、可用空间和数据库占用后重试。

## 运行日志与私密崩溃报告

守护进程 `lockbayd` 的运行日志仅由环境变量控制，不修改 TOML v1 配置文件，也不向 `stdout`/`stderr` 写入日志，确保 `--print-schema` 的纯 JSON `stdout` 与 4 条固定 `stderr` 协议行不受影响（`--print-schema` 与 `--internal-pty-owner` 模式跳过日志与崩溃钩子初始化）。

|环境变量|默认值|合法值与说明|
|---|---|---|
|`RUST_LOG`|未设|最高优先级，标准 `tracing` 过滤指令，设置时覆写 `LOCKBAY_LOG_LEVEL`；空串或非法指令启动期直接报错退出。|
|`LOCKBAY_LOG_LEVEL`|`info`|`error`、`warn`、`info`、`debug`、`trace`、`off`（设为 `off` 且未设 `RUST_LOG` 时跳过文件日志写入）；非法值启动期直接报错退出。|
|`LOCKBAY_LOG_FORMAT`|`text`|`text`（无 ANSI 单行文本）或 `json`（JSONL）；非法值启动期直接报错退出。|
|`LOCKBAY_LOG_RETENTION`|`7`|整数 `1`–`90`，对应按日轮转保留文件数；超界或非整数启动期直接报错退出。|

- **轮转运行日志**：写入 `<data_dir>/logs/lockbayd.YYYY-MM-DD.log`（按日轮转，不创建符号链接）。启动期校验并收紧 `<data_dir>/logs` 权限（拒绝符号链接与 Windows 重解析点；Unix `0700`，Windows 仅当前用户可继承 DACL）。若目录不可写或权限校验失败，自动降级为无文件日志，不阻断 `lockbayd` 启动。所有结构化日志字段均清洗换行与控制字符，且不输出 Bearer 令牌、WebSocket 票据、`meter_key` 或用户正文。
- **守护进程崩溃报告**：启动期预打开受权限保护的 `<data_dir>/logs/crash.log`（拒绝符号链接与重解析点；Unix `0600`，Windows 仅当前用户 DACL）。发生未捕获致命 panic 时非阻塞写入时间、组件、位置、截断摘要及堆栈，并仅向 `stderr` 输出一行固定脱敏摘要 `lockbayd: fatal internal error (report_written=true|false)`；被 `with_caught_unwind` 边界捕获的内部工作线程 panic 仅静默写 `crash.log`，不向 `stderr` 输出噪声。
- **CLI 脱敏 Panic 钩子**：`lockbay` 短命 CLI 不引入日志后端，也不主动创建 `<data_dir>/logs`。仅当受保护的 `<data_dir>/logs` 已存在且非链接/重解析点时尝试追加写入 `<data_dir>/logs/cli-crash.log`；发生 panic 时绝不写 `stdout`，仅向 `stderr` 输出单行固定脱敏 JSON `{"code":"INTERNAL_ERROR","app":"lockbay","report_written":true|false}`。

## 升级、回退与排障

旧配置缺省时不创建个人库。关闭记忆并重启会停止访问，不删除数据。升级/回退前先停服并保留目录及伴随文件，不覆盖未知高版本数据库。配置错误按文件类别和位置修正后再启动。401 检查令牌轮换、目录与环境覆盖，403 检查 Client、Origin 和开关，409 检查 PID、停机状态或并发写入。端口占用先核实实例，不删除在用锁。

### SQLite 任务与审计回滚手册

从 Lockbay 源码目录用 Python 3.12 及以上运行 `scripts/lockbay_backup.py`（依赖同目录拆分的恢复模块 `scripts/lockbay_restore.py`，二者须保持同目录，已适配 `python -I -B` 隔离模式与跨工作目录调用）。仅用于受信本机的同版本、同路径恢复。`$repo` 指向实际工作区根，`$data` 指向该实例专用数据目录。备份位置应在两者之外，父目录预先限制为当前用户独占，每次指定全新的子目录。在 Windows 上先核对继承的 ACL。备份含提示词和审计数据，没有加密。按审计保留要求管理所有副本，包括 `raw` 和 `.before-*`。

**范围**包括唯一的 `.harness/blackboard.db` 或 `.lockbay/blackboard.db`、累计执行与验证时长、限额和逐请求实报，以及 `$data/audit.db`。审计库由该实例的所有工作区共享，整库回退会影响其他工作区。先确认所有相关工作区均可回退，另存回退点之后的审计证据。注册表、个人记忆、Git 对象、工作树、日志、配置和网关回执需要单独保全，凭据不随库恢复。真实费用不能撤销。恢复旧账会丢失之后的请求 ID 和已计费用，完成网关与供应商对账、核准剩余额度前保持调度和转发关闭。

1. 暂停新调用，结清在途请求，排空任务和审批，停止调度并暂停写入。热备可保持 daemon 在线。需要字节级原件时，关闭桌面、所有相关 daemon 和数据库工具后冷备。以下命令按需选用。

   ```powershell
   python -I -B scripts/lockbay_backup.py hot $repo $data $hotFolder
   python -I -B scripts/lockbay_backup.py cold $repo $data $coldFolder
   ```

   热备固定两个 SQLite 读快照，用在线备份 API 合入 WAL 中的已提交帧。两次固定之间若检测到主库提交，先释放两个读事务，再重新固定，合计最多 8 次。仍冲突则失败，降低写入压力后换新目录重做。持续写入时可用 `hot` 取得崩溃一致的恢复点，可能包含未决审批或已准入未结算的请求。两个库的业务动作没有跨库事务保证。审计库默认使用回滚日志并配置 500 毫秒 `busy_timeout`，短时热备读取可平滑等待而不丢写，但计划内回退仍建议先排空审批和结算。冷备在 `raw` 原样保留两个库及现有 `-wal`、`-shm`、`-journal`，在独立副本恢复已提交内容并重建共享内存索引。两种方式均输出两份独立镜像和 `manifest.json`。只有退出码为 0 且双库完整性检查成功才能使用。哈希仅检测损坏，请单独保护清单。

2. **停机后才能回滚**。先将当前状态冷备到另一个新目录，核实工作树及分支与目标备份相符。选择同一批的 `$hotFolder` 或 `$coldFolder` 作为 `$restoreFolder`。下例会替换两个库。

   ```powershell
   python -I -B scripts/lockbay_backup.py restore $repo $data $restoreFolder
   # 若恢复进程中断，daemon 保持停止并保留现场后执行回退恢复
   python -I -B scripts/lockbay_backup.py recover $repo $data $restoreFolder
   ```

   冷备和回滚需同时取得 `daemon.lock` 和 `.harness/workspace.lock`，锁忙时核对进程，勿删除锁。恢复先校验路径、哈希、表结构和 `PRAGMA integrity_check`，再把回滚清单及原六文件哈希写入备份目录的 `.restore.json`，将现有数据库及伴随文件移至各自同批 `.before-<编号>`，最后在各自文件系统内重命名安装镜像。不要把旧 WAL 或 SHM 覆盖到新镜像上。普通替换异常会尝试复位原文件。若进程在跨目录替换期间中断，保持 daemon 停止、保留目录和清单，并用相同参数执行 `recover`，逐文件恢复和校验原件。不要删除清单、`.before-*` 或临时目录来绕过恢复。两个目录之间没有断电原子性，`recover` 仅针对仍可读取的进程中断现场。

3. 重启后对照备份核对任务、时长、`usage` 和分页 `usage/requests`，检查 `events` 七字段及时间范围。活跃任务会按异常中断规则恢复，超过七天的审计记录会被清理，授权不会恢复。未核对清楚前禁止恢复计费调用。可用 `python -B tests/loopback/current_backup.py`、`python -B tests/loopback/current_active_backup.py` 和 `python -B tests/loopback/current_restore_crash.py` 在一次性本地实例演练静态、活跃写入和跨目录进程中断恢复。
