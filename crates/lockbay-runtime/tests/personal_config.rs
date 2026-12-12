use lockbay_runtime::personal::{NewRecord, Personal};
use std::fs;
type Result = std::result::Result<(), Box<dyn std::error::Error>>;

#[test]
fn handbook_is_executable() -> Result {
    let dir = tempfile::tempdir()?;
    let manual = include_str!("../../../docs/operations/CONFIGURATION.md").replace("\r\n", "\n");
    let mut examples = manual.split("```toml\n").skip(1);
    fs::create_dir(dir.path().join("agents.d"))?;
    for file in ["config.toml", "policy.toml", "agents.d/reviewer.toml"] {
        let (text, _) = examples
            .next()
            .ok_or("missing example")?
            .split_once("```")
            .ok_or("unclosed")?;
        fs::write(dir.path().join(file), text)?;
    }
    assert!(examples.next().is_none());
    let hub = Personal::open(dir.path())?;
    assert_eq!(hub.discover().agents.len(), 4);
    assert_eq!(hub.servers().servers[0].status, "DECLARED");
    assert_eq!(hub.jobs().jobs[0].mode, "PREVIEW");
    let boundary = hub.create(NewRecord {
        text: "z".repeat(1024),
    })?;
    assert_eq!(boundary.text.len(), 1024);
    hub.delete(&boundary.id)?;
    assert!(
        hub.create(NewRecord {
            text: "z".repeat(1025)
        })
        .is_err()
    );
    std::thread::scope(|scope| {
        let mut workers = Vec::new();
        for index in 0..8 {
            let hub = &hub;
            workers.push(scope.spawn(move || {
                hub.create(NewRecord {
                    text: index.to_string(),
                })
            }));
        }
        for worker in workers.drain(..) {
            assert!(worker.join().is_ok_and(|result| result.is_ok()));
        }
    });
    assert_eq!(hub.records(None, 20)?.records.len(), 8);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        for name in ["", "memory.db", "memory.db-wal", "memory.db-shm"] {
            assert_eq!(
                fs::metadata(dir.path().join(name))?.permissions().mode() & 0o077,
                0
            );
        }
    }
    Ok(())
}

#[test]
fn semantic_rules_include_locations_without_input() -> Result {
    for (file, body, expected) in [
        (
            "policy.toml",
            "version=1\nmemory_max_bytes=2049",
            "policy.toml:2:18: memory_max_bytes",
        ),
        (
            "config.toml",
            "version=1\n[[schedules]]\nid='demo'\ncron='sentinel'\naction='discover'",
            "config.toml:4:6: invalid daily UTC cron",
        ),
        (
            "agents.d/demo.toml",
            "version=1\npreset_id='sentinel'",
            "agents.d:2:11: unsupported preset_id",
        ),
    ] {
        let dir = tempfile::tempdir()?;
        fs::create_dir(dir.path().join("agents.d"))?;
        fs::write(dir.path().join(file), body)?;
        let message = Personal::open(dir.path())
            .err()
            .ok_or("unexpected success")?
            .to_string();
        assert!(message.starts_with(expected), "{message}");
        assert!(!message.contains("sentinel"));
    }
    Ok(())
}

#[test]
fn malformed_config_is_fatal_and_redacted() -> Result {
    for (file, body) in [
        ("config.toml", "version=2"),
        ("config.toml", "version=1\ntoken='sentinel'"),
        ("config.toml", "version=1\nmemory_enabled=1"),
        (
            "config.toml",
            "version=1\n[[mcp_servers]]\nid='A'\ntransport='stdio'\n[[mcp_servers]]\nid='a'\ntransport='stdio'",
        ),
        (
            "config.toml",
            "version=1\n[[schedules]]\nid='demo'\ncron='60 0 * * *'\naction='discover'",
        ),
        ("policy.toml", "version=1\nmemory_max_bytes=2049"),
        ("agents.d/custom.toml", "version=1\npreset_id='codex'"),
        ("agents.d/demo.toml", "version=1\npreset_id='shell'"),
    ] {
        let dir = tempfile::tempdir()?;
        fs::create_dir(dir.path().join("agents.d"))?;
        fs::write(dir.path().join(file), body)?;
        let err = Personal::open(dir.path())
            .err()
            .ok_or("invalid config accepted")?;
        assert!(!err.to_string().contains("sentinel"));
        assert!(!dir.path().join("memory.db").exists());
    }
    Ok(())
}

#[test]
fn reject_linked_profiles_and_memory() -> Result {
    let external = tempfile::tempdir()?;
    let dir = tempfile::tempdir()?;
    let profiles = dir.path().join("agents.d");
    #[cfg(windows)]
    junction::create(external.path(), &profiles)?;
    #[cfg(unix)]
    std::os::unix::fs::symlink(external.path(), &profiles)?;
    assert!(Personal::open(dir.path()).is_err());
    let data = tempfile::tempdir()?;
    fs::write(
        data.path().join("config.toml"),
        "version=1\nmemory_enabled=true",
    )?;
    let target = external.path().join("original");
    fs::write(&target, "unchanged")?;
    fs::hard_link(&target, data.path().join("memory.db"))?;
    assert!(Personal::open(data.path()).is_err());
    assert_eq!(fs::read_to_string(target)?, "unchanged");
    Ok(())
}
