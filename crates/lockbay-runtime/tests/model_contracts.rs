use lockbay_core::{CommandRisk, WorkspaceId, review_command};
use lockbay_runtime::{
    Change, Directory, Registry, RegistryError,
    manual::{Decision, Notice, Notify, Terminals},
};
use lockbay_store::{RegistryDisk, WorkspaceRoot};
use std::{
    fs,
    sync::{Arc, mpsc},
};

type Result = std::result::Result<(), Box<dyn std::error::Error>>;

#[test]
fn focus_close_and_rejected_changes_preserve_registry_projection() -> Result {
    let temp = tempfile::tempdir()?;
    let data = temp.path().join("data");
    let first = temp.path().join("first");
    let second = temp.path().join("second");
    fs::create_dir(&first)?;
    fs::create_dir(&second)?;
    let root = WorkspaceRoot::resolve(&first)?;
    let one = WorkspaceId::for_resolved_root(root.path()).to_string();
    let two = WorkspaceRoot::resolve(&second)?.id().to_string();
    let mut registry = Registry::start(
        &first,
        Directory {
            data: &data,
            legacy: None,
        },
    )?;
    registry.change(Change::Open(second))?;
    assert_eq!(registry.snapshot().active_workspace_id.as_ref(), Some(&two));
    registry.change(Change::Focus(one.parse()?))?;
    let mut scope = registry.scope(one.parse()?)?;
    let hub = scope.terminals();
    let before = scope.refresh().meta.metadata_version;
    let after = scope.refresh().meta.metadata_version;
    assert_eq!(before.instance, after.instance);
    assert_eq!(before.mount, after.mount);
    assert_eq!(before.sequence + 1, after.sequence);
    registry.change(Change::Close(one.parse()?))?;
    assert!(hub.is_closed());
    assert!(
        hub.check(
            &"agent-1".parse()?,
            "git status".into(),
            (&first, &first),
            Arc::new(|_| {})
        )
        .is_err()
    );
    let remaining = registry.snapshot();
    assert_eq!(remaining.workspaces.len(), 1);
    assert_eq!(remaining.workspaces[0].meta.workspace_id, two);
    assert_eq!(remaining.active_workspace_id.as_ref(), Some(&two));
    for op in [Change::Focus(one.parse()?), Change::Close(one.parse()?)] {
        assert!(matches!(
            registry.change(op),
            Err(RegistryError::MissingWorkspace(_))
        ));
        assert_eq!(
            serde_json::to_value(registry.snapshot())?,
            serde_json::to_value(&remaining)?
        );
    }
    registry.change(Change::Close(two.parse()?))?;
    assert!(registry.snapshot().active_workspace_id.is_none());
    assert!(registry.snapshot().workspaces.is_empty());
    drop(registry);
    let saved = RegistryDisk::open(&data)?.load(None)?;
    assert!(saved.open_roots.is_empty());
    assert!(saved.active_root.is_none());
    Ok(())
}

#[tokio::test(start_paused = true)]
async fn independent_tickets_correlate_and_never_cache_without_a_task() -> Result {
    let temp = tempfile::tempdir()?;
    let hub = Terminals::default();
    let agent = "agent-1".parse()?;
    let command = "git -c color.ui=false status";
    let CommandRisk::Approval(action, reason) = review_command(command) else {
        return Err("expected approval".into());
    };
    let (sender, events) = mpsc::channel();
    let notify: Notify = Arc::new(move |event| {
        let _ = sender.send(event);
    });
    let ask = || {
        hub.check(
            &agent,
            command.into(),
            (temp.path(), temp.path()),
            notify.clone(),
        )
    };
    let first = ask()?;
    let second = ask()?;
    let pending = hub.pending();
    assert_eq!(pending.len(), 2);
    assert_ne!(pending[0].request_id, pending[1].request_id);
    for request in &pending {
        let Notice::Required(notice) = events.try_recv()? else {
            return Err("expected request".into());
        };
        chrono::DateTime::parse_from_rfc3339(&notice.created_at)?;
        let expected = serde_json::json!({
            "request_id":request.request_id, "agent_id":"agent-1", "task_id":null,
            "action_type":action,"reason":reason,"command":command,"cwd":temp.path(),
            "approved":null,"allow_task_similar":false,"created_at":notice.created_at
        });
        assert_eq!(serde_json::to_value(notice)?, expected);
        assert_eq!(serde_json::to_value(request)?, expected);
    }
    drop(first);
    let approve = || Decision {
        approved: true,
        allow_task_similar: true,
    };
    assert!(
        hub.decide(&pending[0].request_id.parse()?, approve())
            .is_err()
    );
    assert_eq!(hub.pending().len(), 1);
    assert_eq!(hub.pending()[0].request_id, pending[1].request_id);
    let key = pending[1].request_id.parse()?;
    let resolved = hub.decide(&key, approve())?;
    assert!(!resolved.allow_task_similar);
    assert!(second.resolve().await.allowed);
    assert!(hub.decide(&key, approve()).is_err());
    for (request, decision) in pending.iter().zip([false, true]) {
        let Notice::Resolved(notice) = events.try_recv()? else {
            return Err("expected resolution".into());
        };
        let mut expected = serde_json::to_value(request)?;
        expected["approved"] = decision.into();
        assert_eq!(serde_json::to_value(notice)?, expected);
    }
    let third = ask()?;
    assert_eq!(hub.pending().len(), 1);
    assert!(!third.resolve().await.allowed);
    assert!(hub.pending().is_empty());
    let Notice::Required(last) = events.try_recv()? else {
        return Err("missing re-ask".into());
    };
    let Notice::Resolved(timeout) = events.try_recv()? else {
        return Err("missing expiry".into());
    };
    assert_eq!(last.request_id, timeout.request_id);
    assert_eq!(timeout.approved, Some(false));
    assert!(events.try_recv().is_err());
    Ok(())
}
