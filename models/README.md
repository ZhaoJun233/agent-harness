# Lockbay concurrency models

Run from `models/` with Java and a trusted `tla2tools.jar` outside the repo.
Point `TLA_JAR` at its absolute path. Use a fresh scratch directory for each run.

```powershell
$scratch = New-Item -ItemType Directory -Path (Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString()))
foreach ($model in 'WorkspaceRegistry', 'TaskDag', 'PolicyProxy') {
    java -XX:+UseParallelGC -cp $env:TLA_JAR tlc2.TLC -workers 1 -metadir "$scratch/$model" -config "$model.cfg" "$model.tla"
    if ($LASTEXITCODE -ne 0) { throw "$model failed: $LASTEXITCODE" }
}
```

Require complete exploration with zero remaining states and no invariant,
temporal or deadlock errors. Terminal states explicitly permit stuttering.
These checks cover finite protocols, not the implementation or OS scheduling.

## WorkspaceRegistry

Two mounted repositories can change focus, each with one busy slot. `Drain`
models a stop followed by a close request, not a blocking close API. The
runtime rejects busy closes (`lockbay-runtime/src/registry.rs`); the model
assumes an eventual release and a fair retry of close. The admission gate
corresponds to `manual/scheduler.rs`. `Receive` delivers versions in arbitrary
order; ranks 1–3 represent ordered `(mount, sequence)` pairs from one daemon
instance, as in `frontend/src/hooks/workspaceGitMetadata.ts`. Restart and
remount are outside this model. Check focus validity, no admission during
drain, no metadata rollback and eventual unmount under the fairness assumptions.

## TaskDag

Two workers can read the same pending leaf after both parents complete. The
second check and write are atomic (`lockbay-store/src/execution.rs`). A common
base means HEAD or a parent tip covers both snapshots (`worktrees/execution.rs`).
Before binding, divergent parents allow defer, returning the attempt count.
Verification may finish or take one auto-fix round (`manual/rounds.rs`). Check
exclusive ownership, dependency readiness and terminal stability within one
execution. No eventual merge is assumed. Explicit user retry starts a new
execution, outside this model. Run `cargo test --locked -p lockbay-store --test
claim_race` from the repository root for the two-connection SQLite regression.

## PolicyProxy

Two consecutive tasks share a slot. Each has two request keys and one action
class. `Disconnect` models ticket drop or timeout with cancellation under the
state lock (`manual/hook.rs`); it is weakly fair for a continuously live ticket.
`Resolve` remembers only a task-scoped approval, and `Retire` discards the run
and its cache (`manual/approval.rs`). Check live ownership, eventual removal of
pending requests, and that no other task consumes a remembered approval.
Request keys are local to a run; delayed delivery across retired runs is not
modeled. The daemon tests `policy_terminal_and_scheduler` and `workspace_and_files`
exercise real request cancellation and registry lifecycle respectively.
