# Lockbay 个人中枢 REST 增量契约

每个数据目录一个个人空间，不接收工作区参数，不向任务注入记忆。见[配置与调用示例](../operations/CONFIGURATION.md)。运行 `cargo run --locked --bin lockbayd -- --print-schema` 导出 JSON Schema。所有响应字段必返，数组无数据为 `[]`，可空字段显式为 `null`。

仅本机 HTTP，默认 `127.0.0.1:18420`，Host 为 `127.0.0.1` 或 `localhost`。要求 Bearer 令牌及 `X-Lockbay-Client: desktop-ui`，兼容旧 Client 头；可选 `X-Lockbay-Parent-Pid` 须匹配。若带 Origin，仅接受 `tauri://localhost`、`http://tauri.localhost`、`https://tauri.localhost`；`--allow-dev-origin` 另允许 `http://localhost:5173` 和 `http://127.0.0.1:5173`。不允许重复 Origin。成功与错误响应均为 UTF-8 JSON，均带 `Cache-Control: no-store`。不接受未列出的请求体、重复字段或额外参数。手录仅接受唯一的 `Content-Type: application/json` 和顶层对象，不接受数组、媒体类型参数或 `+json` 变体。

| 方法与路径 | 输入与输出 |
|---|---|
| `GET /api/agents/discover` | 200 `agents` 数组，项含 `id`、`preset_id`（claude/codex/gemini）、`source`（builtin/profile）、`available` 布尔值。只查本机可执行文件，不启动、不检查登录、不返回路径。与五项 `/api/presets` 和仓内槽位不同。 |
| `GET /api/mcp/servers` | 200 `servers` 数组，项含 `id`、`transport=stdio`、`status=DECLARED`，不连接服务。 |
| `GET /api/schedules/jobs` | 200 `as_of` 和 `jobs` 数组，项含 `id,cron,action,enabled,mode,next_at`。`mode=PREVIEW`，`action=discover`；`next_at` 严格晚于 `as_of`，禁用为 null。时间均为 UTC 秒 `YYYY-MM-DDTHH:mm:ssZ`。不后台执行。 |
| `POST /api/memory/records` | `application/json`，最多 16 KiB，仅 `{"text":"笔记"}`，去首尾空白后 1 至策略上限字节，不含控制字符、已知凭证。201 返回记录。 |
| `GET /api/memory/records` | 可选 `after` 为正十进制 ID 字符串（无前导零，最大 9223372036854775807），`limit` 1–50，默认 20。200 `records` 按数值 ID 升序，严格大于游标；`next_after` 为末条 ID 或末页 null。删除游标记录仍可续读。 |
| `DELETE /api/memory/records/{id}` | 200 `{"id":"1","deleted":true}`；重复删除 404。 |

前三类列表按 ID ASCII 排序。记忆记录示例：`{"id":"1","text":"笔记","provenance":{"source":"manual","created_at":"2026-12-12T00:00:00Z"},"state":"ACTIVE"}`。ID 由数据库分配，删除不复用。来源和状态不可指定。`manual` 仅代表手录接口，不证明调用者身份。

错误体 `{code,message}`：400/413 `VALIDATION_ERROR`（非法输入/超限），401 `UNAUTHORIZED`，403 `FORBIDDEN`（来源、客户端、Host 或功能关闭），404 `NOT_FOUND`，409 `CONFLICT`（PID、关闭中或写冲突），500 `INTERNAL_ERROR`。不要记录令牌和正文。

## 手动终端与只读回看（P2）

`/ws/terminal/{ws_id}/{agent_id}` 与 `/ws/events` 在握手阶段校验受信 Origin、`parent_pid`（不匹配或工作区已关闭返回 403）与单次短时票据（缺失或重复使用返回 401）。终端通道仅接受 `input` 与合法 `resize` 文本帧；发送二进制帧时服务端返回关闭帧 `1003 Text frames only`，工作区关闭时终端通道返回 `1000 Workspace closed`（前端收到后立即停连不再退避重连）。受保护 Shell 在服务端重建可见行编辑，未经确认的 Enter、未知控制序列和超长草稿不会转发给子进程。最多 32768 字符参与单行编辑；越界行拒绝并清空，不执行其残余输入。输入草稿不属于已提交命令，不纳入重连回放。

审批提示使用临时终端备用屏（`\x1b[?1049h`），提示字符经尺寸裁剪后本地显示，不送入 Shell。若交互子程序当前占用备用屏，服务端延迟可见提示（零额外字节注入），避免切换或清除子程序自己的屏幕。待审批与拒绝详情通过审批 REST/事件及只读回看提供。终端极窄时提示保留状态前缀（如 `8×2` 的 `PAUSED`/`DENIED`、`2×1` 的 `PA`/`DE`、`1×1` 的 `P`/`D`）。服务端按子进程产生的 ANSI 模式记录主屏与备用屏状态，PTY 重绘随子进程输出处理。

`GET /api/workspaces/{ws_id}/agents/{agent_id}/review`（`Cache-Control: no-store`）返回最近一次手动会话的去 ANSI 只读输出快照或 `null`（带 `verify_cmd` 的手动运行在启动时开启记录，受保护 Shell 在出现策略提示时按需开启），最多保留 131072 个字符，超限时返回尾部并标记 `truncated`。该结果不是执行凭证，也不包含未提交草稿或输入缓冲。审批提示和子进程输出可能含敏感内容，调用方不得公开或长期复制保存。双轨可见语义与因果独立验收见 [HISTORY_BEHAVIOR.md](../../tests/loopback/HISTORY_BEHAVIOR.md)。

## 调度快照与工作树并发（W2 / W3）

调度器准备工作树、生成快照，以及手动合并、重试、删除或移除工作树执行 Git 期间，可以查询任务列表、续期心跳、申请准入和结算。读取任务时可见最近发布的状态。调度器完成任务时一并发布状态与 `snapshot_commit`。合并成功时发布目标分支及合并提交。清理完成后发布解绑、重试或删除结果。

同一工作区的文件读写、工作树差异、合并、移除、任务重试、删除、带依赖的任务创建及手动启动按顺序访问工作树。占用工作树期间暂缓领取新任务，关闭该工作区返回 409。等待工作树锁超过 5 秒返回 `409 CONFLICT` 和 `Workspace worktrees busy`，本次操作未执行。刷新状态后可以重试。此等待上限不包括实际执行 Git 的时间。已开始的操作可能在客户端断开后完成，超时后应先核对实际状态。

`GET /api/workspaces/{ws_id}/agents` 与 `agent_status` 事件提供最近发布的槽位快照。手动启动返回 `RUNNING` 时可能仍在准备工作树，`worktree_id` 和 `worktree_path` 同时为空，准备完成后一起发布。自然退出可保留工作树。移除或启动回滚期间仍可读到上次发布的路径，不能据此保证目录存在。若移除已删除目录，但释放分支失败，槽位清空这两个字段，接口仍返回错误。保留清理清单，排除分支冲突后按原工作树 ID 重试移除。

`pid` 是最近观测到的受管主进程号，验证阶段可指向命令解释器。启动中、两进程之间和退出处理中均可能为 `null`。进程退出与监视器发现退出之间可能短暂保留旧值，轮询、系统调度和消息传输均有延迟，没有固定时限。内部按运行代次和进程号核对退出通知。客户端不要用 PID 判断存活、标识运行代次、授权或直接结束进程。REST 响应与事件经不同连接到达，重连后请重新查询槽位。

## 调度任务用量接口

以下是调度任务的独立接口。保持本机回环、Host 校验及 `Cache-Control: no-store`。`POST /api/workspaces/{ws_id}/tasks` 接受可选 `usage_limits` 对象，含可选 `tokens` 和 `cost`。限额为正整数，实报接受零，单个数值最大为 `9223372036854775807`。`cost` 必须同时包含 `currency`（三个大写 ASCII 字母，由网关确认实际币种）和 `minor`（整数最小单位）。原有任务列表、创建响应和事件字段不变。下列相对路径基于 `/api/workspaces/{ws_id}/tasks/{task_id}/usage`。

| 请求 | 约定 |
|---|---|
| `GET` 基路径 | 桌面凭据，返回 `limits`、`tokens`、按币种汇总的 `costs`、请求数 `requests`、分别缺报的请求数 `missing_tokens`、`missing_cost`、有效心跳 `online`、计量暂停 `paused`、用量耗尽 `exhausted`。未上报与实报零不同，累计值需按精确整数读取。执行时长另按任务状态判断。 |
| `GET /requests?offset=0` | 桌面凭据，按准入顺序返回最多 50 行，每行 `request_id,attempt,tokens,cost`，缺项为 null。`offset` 从零开始，省略取零。 |
| `POST /events` | 本机受信网关专用 Bearer，`X-Lockbay-Client: usage-gateway`，不得带 Origin，JSON 对象最大 4096 字节。成功 200 返回用量状态。未配置网关或凭据错误 401，客户端或 Origin 错误 403，格式错误 400，任务不存在 404，过期尝试、未准入、能力不足或冲突 409。 |

网关事件样例按实际调用顺序排列，每个对象独立发送。下例数值均为合成数据。

```json
{"event":"heartbeat","attempt":1,"runner_sha256":"<运行配置摘要>","tokens":true,"currency":"USD"}
```

```json
{"event":"begin","attempt":1,"request_id":"gw-01"}
```

```json
{"event":"settle","request_id":"gw-01","tokens":4,"cost":{"currency":"USD","minor":1}}
```

1. 先确认该任务所有模型调用均经网关。按顺序对 `preset_id`、`custom_cmd` 和任务 `verify_cmd` 取原始 UTF-8 字节，缺省用空串。每项前加 8 字节无符号大端字节长度，再串联计算 SHA-256 小写十六进制。`attempt` 取当前 `attempt_count`。`tokens` 表示能否提供实际总量，`currency` 表示可提供实扣的币种。每次尝试需独立握手，5 秒内续约。
2. `begin` 只在进程执行、来源在线且无待审批、无已限维度欠报、无耗尽时准入。请求 ID 为工作区唯一的 1–128 字节可见 ASCII，不含空格。仅本次 `begin` 返回 200 可转发一次，响应中的 `paused` 表示下一笔是否被挡住。重复准入返回 409。响应不确定时先查账，禁止盲目再发。
3. `settle` 可在审批、停止、重试或重启后使用原工作区、任务和请求 ID 提交。至少给出该请求一个实际总值。允许补齐另一项，相同值重复上报不累加，冲突或错配拒绝。网关应持久保留待确认实报，待原工作区打开后重送。未限维度不阻断后续调用。部署与应急步骤见[配置手册](../operations/CONFIGURATION.md)。

### 受管网关握手

`lockbayd --managed-gateway --meter-key-stdin` 启用实例级暂停。`POST /api/usage/gateway` 复用上述网关专用 Bearer、客户端、Origin、4096 字节和 `no-store` 约束。只传控制动作，不接受长期密钥。未启用受管模式时，已鉴权的控制请求返回 409，原有计量事件协议不变。未配置计量密钥或桌面凭据访问返回 401，错误客户端或携带 Origin 返回 403。

|请求 JSON|成功响应与状态|
|---|---|
|`{"action":"handshake"}`|仅初始状态可用，200 返回 `{"challenge":"<一次性 UUID>"}`，保持暂停。|
|`{"action":"activate","challenge":"<一次性 UUID>"}`|受信网关验证密钥、完成撤销与回执核对后回送挑战。仅本次握手可用，200 返回 `{"paused":false}`。每个任务仍需独立心跳。|
|`{"action":"pause"}`|任意阶段幂等，200 返回 `{"paused":true}`，使全部已打开工作区的心跳立即失效。|

受管实例在激活前、主动暂停后以及已鉴权的控制动作格式或状态错误后，`heartbeat` 和 `begin` 返回 409。错误控制动作返回 409 并锁定暂停，延迟到达的激活请求不能恢复准入。`settle` 和桌面查账仍可使用。暂停与准入在注册表锁内串行生效，已获准的在途调用需保留回执。主动暂停或握手失败后必须重启并更换短期密钥。任务用量响应字段不变，未耗尽的设限任务失去心跳时显示 `online=false`、`paused=true`。挑战只确认本次握手，长期凭据校验和上游撤销由受信网关负责。
