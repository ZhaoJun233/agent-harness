# Finite models and executable contracts

Run the three original specifications as described in [README](README.md),
adding `-coverage 1` to TLC. Require an empty queue, no errors, and nonzero
generated transitions for each named action. An action may lead only to
already visited states (for example `Defer`). No specification is weakened
to account for an implementation gap. The Rust tests below exercise real
operations on temporary state; they do not prove refinement or fairness.

## WorkspaceRegistry

Projection: `mounted` is the set of snapshot workspace IDs, `focus` is
`active_workspace_id` (`None` for 0). The model starts after two opens.

| Property | Actual precondition and postcondition | Evidence and limits |
| --- | --- | --- |
| `Safe`, `Focus`, `Close` | `WorkspaceRoot::resolve` canonicalizes a directory before core `WorkspaceId::for_resolved_root`. Runtime `Registry::change` selects only a mounted ID; a nonbusy close removes it and selects a survivor or `None`. `RegistryDisk::save` persists before publication. | [Registry and tickets](../crates/lockbay-runtime/tests/model_contracts.rs) checks two roots, fallback, rejected focus and repeat close with unchanged snapshot, last close and disk reload. Disk alone serializes `SavedRoots`; it does not validate focus. |
| `Gate`, `Start`, `Release`, `Drain` | `manual/scheduler.rs` checks stop, draining and closed before claiming. `busy()` rejects close with runs, pool or drain. A retired hub rejects new checks. | The registry test checks the retired handle. [Daemon tests](../crates/lockbay-daemon/tests/policy_terminal_and_scheduler.rs) cover busy rejection. Neither proves all concurrent admissions during drain. |
| `Ordered`, `Receive` | `WorkspaceAccess::refresh` increments sequence for one mount. Client ordering belongs to `frontend/src/hooks/workspaceGitMetadata.ts`, not core/store. | Assert stable instance and mount and a unit increment. Out-of-order receive, remount and restart are not proved by this producer test. |
| `Drained` | A caller must stop, release and retry close; the close API does not wait. | Weak fairness of `Release` and `Close` is an assumption, not a production progress guarantee. |

## TaskDag

`claimed` projects to active unbound `RUNNING`; `running` includes a bound
worktree. Ownership requires active status **and** matching agent and attempt,
not simply a non-null historical assignment. The attempt counter here is
relative to the beginning of one execution. Explicit retry is outside `Final`.

| Property | Actual precondition and postcondition | Evidence and limits |
| --- | --- | --- |
| `Safe`: `ParentDone`, `Read`, `Commit` | `Blackboard::create` deduplicates parents. `execution.rs` checks pending status, free slot and all dependencies `COMPLETED`, then repeats the selection in an immediate transaction before incrementing the attempt. | [Two parents](../crates/lockbay-store/tests/model_dag.rs) tests both orders, zero or one completed parent, failed second parent, occupied slot and positive claim. [Two connections](../crates/lockbay-store/tests/claim_race.rs) requires one winner, not a particular winner. |
| `Defer`, `Merge`, `Run` | Unbound running owner can return to pending and refund the attempt. Bind records a path and base; bound defer must conflict. `worktrees/execution.rs`, not SQLite, determines whether a common Git base exists. | Both tests exercise ownership and deferred/bound states. Synthetic base strings do not establish ancestry. Defer can reuse an attempt number; a changed owner is not a same-owner generation proof. |
| `Fix`, `Finish`, `Final` | `Verify` moves running to verifying; `NextRound` returns verifying to running. Runtime `manual/rounds.rs` limits rounds to one or two. Success needs a bound nonwaiting owner and snapshot; failure can occur earlier. Terminal owners cannot advance. | Tests exercise a second round and both terminal outcomes. Rejected transitions compare all rows before/after. Store alone does not enforce the round limit or require every completion to pass verification. |

## PolicyProxy

| Property | Actual precondition and postcondition | Evidence and limits |
| --- | --- | --- |
| `Safe`, `Ask` | Core `review_command` returns an action and reason. `manual/hook.rs` checks admission; `manual/approval.rs` registers a live request and notifies its key. The first request on an active scheduled task can trigger store `Step::Wait`; the last resolution can `Resume`. | Registry and tickets test compares two same-action keys with pending records. Two-parent test separately checks legal wait/resume and rejects duplicate waits, premature resume and verification while waiting. These are not one atomic end-to-end test. |
| `Disconnect`, `Resolve`, `Settled` | Dropping a ticket revokes its key only. Decision removes one pending key; expiry denies. | Drop first, reject late decision, approve second, reject duplicate, expire third under paused Tokio time. Fair disconnect in TLC does not bound OS or network latency. |
| `Reuse`, `Retire` | Remembering requires approval, opt-in and a matching scheduled task. `Run::allowed` is run-local; scheduler creates a fresh run on claim. No durable core/store approval cache. | No-task opt-in must remain false and re-ask. Positive reuse within one scheduled task and isolation across two successive scheduled tasks still require integrated evidence. |

## Property corpus and synthetic audit observations

Rust `proptest!` inventory under `crates/lockbay-core/tests`:

| File | Properties | Inputs and independent checks |
| --- | ---: | --- |
| `identity.rs` | 2 | Valid ASCII suffixes and invalid embedded separators; case-preserving round trip. |
| `path.rs` | 3 | Canonical joins, traversal at depth, propagation of sensitive segment classification. |
| `terminal.rs` | 1 | Printable fragments, submission only on Enter and CRLF coalescing. |
| [boundaries.rs](../crates/lockbay-core/tests/boundaries.rs) | 5 | UTC next slot against wide integer day arithmetic, cumulative spend and consecutive failures against `Budget`, trimmed UTF-8 byte limits, fragmented cursor editing, nested secret formatting. A separate fixed test covers 32768 Unicode scalars across both sides of the cursor and recovery after overflow. |

These are generated cases, not a fuzz corpus or mutation score. Budget state
is not proof of runtime enforcement. Retain any minimized failing input and
seed before fixing a failure. Reproduce from the repository root in pwsh:

```powershell
$env:PROPTEST_CASES='256'
$env:PROPTEST_RNG_SEED='42'
cargo test --offline --locked -p lockbay-core --tests
cargo test --offline --locked -p lockbay-store --test model_dag --test claim_race
cargo test --offline --locked -p lockbay-runtime --test model_contracts
cargo test --offline --locked -p lockbay-daemon --test synthetic_redaction
```

The ticket test checks the existing serialized `Approval` fields: request,
agent and nullable task IDs, action type, reason, command, cwd, creation time,
decision and similarity flag. `created_at` belongs to the request, not a
decision timestamp. Command and cwd are visible operational data. This is
not an audit allowlist. `RedactedSecret` protects formatting only.
[Synthetic design notes](../crates/lockbay-daemon/tests/synthetic_redaction.rs)
checks both the returned JSON and persisted Markdown for six synthetic
markers, plus retained context and explicit replacements. No CDP capture or
external service is requested. This says nothing about screenshot pixels,
arbitrary payloads, raw task logs or exports.

## Durable audit, backup recovery, launcher, and runtime publication contracts

- **Durable correlated audit (`audit.db`)**: [audit.rs](../crates/lockbay-store/src/audit.rs) persists UTC millisecond timestamp, random 16-byte event & correlation UUIDs, action category, result, reason code, and reuse scope with 7-day pruning and a `500ms` SQLite `busy_timeout` so brief online `DELETE`-journal read snapshots finish without dropping audit writes while sustained write locks fail closed (`409` on approvals, fixed stderr warning). Verified by [store audit tests](../crates/lockbay-store/tests/audit.rs), [runtime audit tests](../crates/lockbay-runtime/tests/audit_registry.rs), [current_audit.py](../tests/loopback/current_audit.py), and [current_active_backup.py](../tests/loopback/current_active_backup.py). Local file permissions only; no encryption or physical-wipe guarantee.
- **Dual-DB backup and interrupted cross-directory recovery**: [lockbay_backup.py](../scripts/lockbay_backup.py) and its isolated companion [lockbay_restore.py](../scripts/lockbay_restore.py) back up and restore `blackboard.db` + `audit.db` (`hot`, `cold`, `restore`, `recover`) under `python -I -B`, validating paths, SHA-256 digests, schema, and `PRAGMA integrity_check`, and rolling back interrupted cross-directory restores via `.restore.json` and `.before-*` snapshots. Verified by [current_backup.py](../tests/loopback/current_backup.py), [current_active_backup.py](../tests/loopback/current_active_backup.py), and [current_restore_crash.py](../tests/loopback/current_restore_crash.py). Process-crash recovery only; no power-loss cross-directory atomicity.
- **Windows managed gateway & launcher crash recovery**: [lockbay_credentials.py](../scripts/lockbay_credentials.py), [lockbay_gateway.py](../scripts/lockbay_gateway.py), and [lockbay_launcher.py](../scripts/lockbay_launcher.py) isolate long-lived keys, verify `launcher.db` integrity & strict schema (blocking damaged state as `state` without deleting credentials), and reconcile mid-rotation crash phases (`reserved`/`revoke`/`replay`). Verified by [current_credentials.py](../tests/loopback/current_credentials.py) and [current_launcher.py](../tests/loopback/current_launcher.py).
- **W2 publication points, W3 latest-observed PID, P2 overlay & read-only review**: W2 worktree/snapshot/merge publication points and 5s busy lock timeout are checked by [current_snapshot.py](../tests/loopback/current_snapshot.py) and [current_inspection.py](../tests/loopback/current_inspection.py); W3 latest-observed `pid` with generation-token retirement is checked in [review.rs](../crates/lockbay-runtime/src/manual/review.rs); P2 temporary alternate-screen approval overlay (nested alt-screen deferral, narrow `8x2`/`2x1`/`1x1` clipping, 32,768-char draft) and `/review` read-only snapshot are checked by [current_overlay.py](../tests/loopback/current_overlay.py), [current_scrollback.py](../tests/loopback/current_scrollback.py), and [current_visible_semantics.py](../tests/loopback/current_visible_semantics.py) (dual-track current acceptance alongside the preserved exit-`1` historical replay in [HISTORY_BEHAVIOR.md](../tests/loopback/HISTORY_BEHAVIOR.md)).
