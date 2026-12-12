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
