# Personal config manual examples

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

```toml
version = 1
memory_max_bytes = 1024
```

```toml
version = 1
preset_id = "codex"
```
