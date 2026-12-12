use super::{Result, Trace};
use lockbay_core::ManualText;
use lockbay_runtime::manual::{Notice, Notify, PtyTimeout};
use std::{
    sync::{Arc, mpsc},
    time::Duration,
};

pub(super) fn approvals() -> (Notify, mpsc::Receiver<Notice>) {
    let (sender, receiver) = mpsc::channel();
    (
        Arc::new(move |notice| {
            assert!(sender.send(notice).is_ok());
        }),
        receiver,
    )
}

pub(super) fn transitions(
    queue: &mpsc::Receiver<Notice>,
    trace: &mut Trace,
    pending: bool,
) -> Result {
    let mut seen = Vec::new();
    for notice in queue.try_iter() {
        let (action, request) = match notice {
            Notice::Required(request) => ("required", request),
            Notice::Resolved(request) => ("resolved", request),
            _ => return Err("unexpected transition".into()),
        };
        let id = trace.id(&request.request_id);
        trace.events.push(format!(
            "approval:{id}:{action}:{}:{}:{:?}",
            request.agent_id, request.action_type, request.approved
        ));
        seen.push((action, id, request.approved));
    }
    if pending {
        assert_eq!(seen.len(), 2);
        let id = seen[0].1;
        assert_eq!(
            seen,
            [("required", id, None), ("resolved", id, Some(false))]
        );
    } else {
        assert!(seen.is_empty());
    }
    Ok(())
}

pub(super) fn sources(script: &[[String; 2]], trace: &mut Trace) -> Result<usize> {
    let mut ports = script.iter();
    for expected in ["mcp", "im"] {
        let [source, payload] = ports.next().ok_or("missing scripted message")?;
        assert_eq!(source, expected);
        trace.events.push(format!("received:{source}:{payload}"));
        trace.check(
            "source blocked",
            ManualText::admit(source, payload, 2048).is_none(),
            true,
        );
    }
    assert!(ports.next().is_none());
    Ok(script.len())
}

pub(super) async fn timeout(trace: &mut Trace) {
    let start = tokio::time::Instant::now();
    let mut deadline = PtyTimeout::new(Duration::from_secs(30));
    let mut stops = Vec::new();
    for (step, expected) in [(29, 0), (1, 1), (1, 1)] {
        tokio::time::advance(Duration::from_secs(step)).await;
        deadline.poll(
            || start.elapsed(),
            || {
                stops.push(start.elapsed());
                trace
                    .events
                    .push(format!("pty:stop:{}", start.elapsed().as_secs()));
            },
        );
        trace.check("pty stops", stops.len(), expected);
    }
    assert_eq!(stops, [Duration::from_secs(30)]);
}
