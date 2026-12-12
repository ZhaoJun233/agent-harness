#[path = "fixtures/personal/dag.rs"]
mod dag;
#[path = "fixtures/personal/events.rs"]
mod events;
use lockbay_core::{Budget, ManualText};
use lockbay_runtime::{
    manual::{Decision, Terminals},
    personal::{NewRecord, Personal},
};
use serde::Deserialize;
use serde_json::json;
use std::{collections::BTreeMap, fs, path::Path};

type Result<T = ()> = std::result::Result<T, Box<dyn std::error::Error>>;
#[derive(Deserialize)]
struct Cases {
    safe: Vec<String>,
    ask: Vec<String>,
    blocked: Vec<String>,
    polluted: Vec<String>,
    clean: Vec<String>,
    slots: Vec<usize>,
    sources: Vec<[String; 2]>,
    budget: Vec<[u64; 3]>,
    cron: Vec<[i64; 2]>,
}
#[derive(Default)]
struct Trace {
    events: Vec<String>,
    ids: BTreeMap<String, usize>,
}
impl Trace {
    fn id(&mut self, raw: &str) -> usize {
        let next = self.ids.len();
        *self.ids.entry(raw.into()).or_insert(next)
    }
    fn check(&mut self, case: &str, actual: impl std::fmt::Debug, expected: impl std::fmt::Debug) {
        let actual = format!("{actual:?}");
        assert_eq!(
            actual,
            format!("{expected:?}"),
            "case_id={case}, step={}",
            self.events.len()
        );
        self.events.push(format!("{case}:{actual}"));
    }
}

async fn policy(cases: &Cases, root: &Path, trace: &mut Trace) -> Result<usize> {
    let terminals = Terminals::default();
    let mut count = 0;
    for (expected, commands) in [
        ("SAFE", &cases.safe),
        ("REQUIRES_APPROVAL", &cases.ask),
        ("BLOCKED", &cases.blocked),
    ] {
        assert!(commands.len() >= 10);
        for command in commands {
            let (notify, queue) = events::approvals();
            let answer =
                terminals.check(&"agent-1".parse()?, command.clone(), (root, root), notify)?;
            let result = answer.resolve().await;
            events::transitions(&queue, trace, expected == "REQUIRES_APPROVAL")?;
            trace.check(
                "gate",
                (result.risk_level, result.allowed),
                (expected, expected == "SAFE"),
            );
            assert!(terminals.pending().is_empty());
            count += 1;
        }
    }
    Ok(count)
}

fn memory(cases: &Cases, hub: &Personal, trace: &mut Trace) -> Result<usize> {
    assert!(cases.polluted.len() >= 20 && cases.clean.len() >= 10);
    for text in &cases.polluted {
        trace.check(
            "reject",
            hub.create(NewRecord { text: text.clone() }).is_err(),
            true,
        );
    }
    let messages = events::sources(&cases.sources, trace)?;
    for source in ["", "llm"] {
        trace.check(
            "source",
            ManualText::admit(source, "notes", 2048).is_none(),
            true,
        );
    }
    for text in &cases.clean {
        let row = hub.create(NewRecord { text: text.clone() })?;
        trace
            .events
            .push(format!("memory:insert:{}:{}", row.id, row.text));
    }
    let saved = hub
        .records(None, 50)?
        .records
        .into_iter()
        .map(|row| row.text)
        .collect::<Vec<_>>();
    trace.check("recall", saved, &cases.clean);
    Ok(cases.polluted.len() + cases.clean.len() + messages + 2)
}

#[derive(Default)]
struct Script {
    calls: u32,
}
impl Script {
    fn infer(&mut self, budget: &mut Budget, tokens: u64, failed: bool) {
        if !budget.stopped() {
            self.calls += 1;
            budget.record(tokens, failed);
        }
    }
}
fn cost(cases: &Cases, trace: &mut Trace) -> usize {
    assert_eq!(cases.budget.len(), 3);
    let mut count = 0;
    for &[steps, _, stop] in &cases.budget {
        for mut budget in [
            Budget::new(3, 8, 8),
            Budget::new(8, 3, 8),
            Budget::new(8, 8, 3),
        ] {
            let mut model = Script::default();
            for _ in 0..steps {
                model.infer(&mut budget, 1, true);
            }
            trace.check(
                "cutoff",
                (budget.stopped(), u64::from(model.calls)),
                (stop == 1, steps.min(3)),
            );
            count += 1;
        }
    }
    let mut budget = Budget::new(10, 10, 2);
    for failed in [true, false, true] {
        budget.record(1, failed);
    }
    trace.check("reset", budget.stopped(), false);
    count + 1
}

async fn timing(cases: &Cases, root: &Path, hub: &Personal, trace: &mut Trace) -> Result<usize> {
    assert!(cases.cron.len() >= 3);
    for &[start, expected] in &cases.cron {
        let jobs = hub.preview(chrono::DateTime::from_timestamp(start, 0).ok_or("time")?);
        let next = jobs.jobs[0].next_at.as_deref().ok_or("enabled")?;
        trace.check(
            "midnight",
            chrono::DateTime::parse_from_rfc3339(next)?.timestamp(),
            expected,
        );
        trace.check("disabled", jobs.jobs[1].next_at.is_none(), true);
    }
    let terminals = Terminals::default();
    for disconnected in [true, false] {
        let (notify, queue) = events::approvals();
        let ticket =
            terminals.check(&"agent-1".parse()?, "git push".into(), (root, root), notify)?;
        let id = terminals.pending()[0].request_id.parse()?;
        if disconnected {
            drop(ticket)
        } else {
            trace.check("timeout", ticket.resolve().await.allowed, false);
        }
        events::transitions(&queue, trace, true)?;
        trace.check("cancel", terminals.pending().len(), 0);
        trace.check(
            "late",
            terminals
                .decide(
                    &id,
                    Decision {
                        approved: true,
                        allow_task_similar: false,
                    },
                )
                .is_err(),
            true,
        );
    }
    events::timeout(trace).await;
    Ok(cases.cron.len() + 4)
}

async fn run(seed: u32) -> Result<Vec<u8>> {
    let cases: Cases = serde_json::from_str(include_str!("fixtures/personal/cases.json"))?;
    let dir = tempfile::tempdir()?;
    let root = dir.path();
    fs::write(
        root.join("config.toml"),
        "version=1\nmemory_enabled=true\n[[schedules]]\nid='daily'\ncron='0 0 * * *'\naction='discover'\nenabled=true\n[[schedules]]\nid='off'\ncron='0 0 * * *'\naction='discover'",
    )?;
    let hub = Personal::open(root)?;
    let mut trace = Trace::default();
    let mut stats = Vec::new();
    for (suite, total) in [
        ("policy", policy(&cases, root, &mut trace).await?),
        ("memory", memory(&cases, &hub, &mut trace)?),
        ("dag", dag::graphs(&cases.slots, seed, root, &mut trace)?),
        ("cost", cost(&cases, &mut trace)),
        ("timing", timing(&cases, root, &hub, &mut trace).await?),
    ] {
        assert!(total > 0);
        stats.push(json!({"suite":suite,"seed":seed,"passed":total,"total":total}));
    }
    Ok(serde_json::to_vec(
        &json!({"events":trace.events,"metrics":stats}),
    )?)
}

#[tokio::test(start_paused = true)]
async fn deterministic_offline_eval() -> Result {
    for seed in [3, 17, 42] {
        let first = run(seed).await?;
        let second = run(seed).await?;
        assert_eq!(first, second, "seed={seed}");
        let report: serde_json::Value = serde_json::from_slice(&first)?;
        for result in report["metrics"].as_array().ok_or("metrics")? {
            eprintln!("{result}");
        }
        eprintln!(
            "seed={seed} runs=2 byte_identical=true bytes={} events={}",
            first.len(),
            report["events"].as_array().ok_or("events")?.len()
        );
    }
    Ok(())
}
