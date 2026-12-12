# Lockbay 本地配置手册

## 安装与启动

安装 Rust 1.100.0、Node 22.12+、pnpm 12.6.0、Git 2.38+、Python 3.12+，执行 `pnpm --dir frontend install --frozen-lockfile`。桌面运行 `python scripts/dev.py`，浏览器调试运行 `python scripts/dev.py --web-only`。生产构建见[根说明](../../README.md)。

## 数据目录和优先级

守护进程 `--host/--port/--workspace/--data-dir` 优先于对应非空 `LOCKBAY_HOST/PORT/WORKSPACE/DATA_DIR`，再回退 `HARNESS_*`，默认 `127.0.0.1`、`18420`、`.`、`~/.lockbay`（Windows `%USERPROFILE%\.lockbay`）。仅接受本机，显式目录跳过默认旧目录导入；使用独立私有目录，不要指定仓库、共享目录或用户主目录。`--ephemeral-parent-pid` 用于测试回收。

CLI `--api-url` 优先于 `LOCKBAY_API_URL`、`HARNESS_API_URL`、`http://127.0.0.1:18420`。非空 `LOCKBAY_TOKEN` 覆盖文件；文件目录按 `--data-dir`、`LOCKBAY_DATA_DIR`、`HARNESS_DATA_DIR`、默认目录取值。前端先读 `VITE_LOCKBAY_API_URL`，再读 `VITE_HARNESS_API_URL`，令牌仅驻内存。

## TOML v1

在最终数据目录按需创建以下 UTF-8 文件，重启生效。无环境变量或 CLI 覆盖这些字段。文件可省略，存在时 `version=1` 必填，每份最多 64 KiB。拒绝链接、重解析点、未知键、凭证字段、错误版本和重复 ID。每类最多 64 项。ID 为 1–64 位 ASCII 字母数字、下划线或连字符，首字符为字母数字，排除 Windows 保留设备名，忽略大小写判重。

`config.toml`：`memory_enabled` 默认 false，下例显式开启。两个数组默认空，项内仅 `enabled` 可省略（默认 false）。MCP 只支持 `stdio` 声明。仅支持 `discover` 预览，UTC 每日 `M H * * *`，分钟 0–59、小时 0–23，十进制无前导零。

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

## 升级、回退与排障

旧配置缺省时不创建个人库。关闭记忆并重启会停止访问，不删除数据。升级/回退前先停服并保留目录及伴随文件，不覆盖未知高版本数据库。配置错误按文件类别和位置修正后再启动。401 检查令牌轮换、目录与环境覆盖，403 检查 Client、Origin 和开关，409 检查 PID、停机状态或并发写入。端口占用先核实实例，不删除在用锁。
