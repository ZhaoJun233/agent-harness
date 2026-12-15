use super::{MergeReport, Merged, Worktree, diff, git, graft, history, manifest, ownership};
use crate::artifacts::{ArtifactError as E, Result};
use std::collections::BTreeSet;

fn collect_conflicts(repo: &std::path::Path, output: &str) -> Vec<String> {
    let mut paths = BTreeSet::new();
    if let Ok(raw) = git::text(repo, &["diff", "--name-only", "--diff-filter=U"]) {
        for line in raw.lines().map(str::trim).filter(|s| !s.is_empty()) {
            paths.insert(line.to_owned());
        }
    }
    for line in output.lines() {
        if let Some(pos) = line.find("Merge conflict in ") {
            let path = line[pos + "Merge conflict in ".len()..].trim();
            if !path.is_empty() {
                paths.insert(path.to_owned());
            }
        }
    }
    paths.into_iter().collect()
}

fn git_identity(t: &Worktree) -> Result<Vec<String>> {
    if ["user.name", "user.email"]
        .iter()
        .all(|k| git::text(&t.repo, &["config", k]).is_ok_and(|s| !s.trim().is_empty()))
    {
        return Ok(vec![]);
    }
    Ok([
        "-c",
        "user.name=Lockbay",
        "-c",
        "user.email=lockbay@localhost",
    ]
    .map(String::from)
    .to_vec())
}

pub(super) fn snapshot(t: &Worktree, extra: &[String]) -> Result<()> {
    let reg = ownership::active(t, true)?;
    let old = ownership::branch_oid(t)?
        .ok_or_else(|| E::Conflict(format!("Branch '{}' is missing", t.branch())))?;
    let head = git::checked_oid(&t.path, "HEAD")?;
    if reg.branch.is_none()
        && !git::run(&t.repo, &["merge-base", "--is-ancestor", &old, &head])?
            .status
            .success()
    {
        return Err(E::Conflict("Refusing snapshot on unrelated HEAD".into()));
    }
    let paths = git::text(
        &t.path,
        &[
            "ls-files",
            "--cached",
            "--others",
            "--exclude-standard",
            "-z",
        ],
    )?;
    let mut omit = std::collections::BTreeSet::new();
    for p in paths
        .split('\0')
        .filter(|p| !p.is_empty() && diff::protected(p, extra))
    {
        omit.insert(p);
    }
    let mut args = vec!["add".into(), "-A".into(), "--".into(), ".".into()];
    args.extend(omit.iter().map(|s| format!(":(literal,exclude){s}")));
    git::text(&t.path, &args)?;
    for p in omit {
        git::text(
            &t.path,
            &["--literal-pathspecs", "reset", "-q", "HEAD", "--", p],
        )?;
    }
    match git::run(&t.path, &["diff", "--cached", "--quiet", "--no-ext-diff"])?
        .status
        .code()
    {
        Some(0) => (),
        Some(1) => {
            let mut args = git_identity(t)?;
            args.extend([
                "commit".into(),
                "-m".into(),
                format!("chore(lockbay): snapshot {}", t.id),
            ]);
            git::text(&t.path, &args)?;
        }
        _ => return Err(E::Git("Cannot inspect snapshot index".into())),
    }
    if reg.branch.is_none() {
        let sha = git::checked_oid(&t.path, "HEAD")?;
        git::text(
            &t.repo,
            &["update-ref", "--no-deref", &t.reference(), &sha, &old],
        )?;
    }
    Ok(())
}

pub(super) fn execute(t: &Worktree) -> Result<Merged> {
    let report = execute_detailed(t, None)?;
    if !report.conflicts.is_empty() {
        return Err(E::Conflict(report.merged.detail));
    }
    Ok(report.merged)
}

pub(super) fn execute_detailed(t: &Worktree, target_commit: Option<&str>) -> Result<MergeReport> {
    ownership::active(t, true)?;
    let m = manifest::load(t)?.unwrap_or(manifest::Manifest {
        links_known: false,
        ..Default::default()
    });
    let extra = manifest::exclusions(t, Some(&m))?;
    let branch = git::text(&t.repo, &["symbolic-ref", "--quiet", "--short", "HEAD"])
        .map_err(|_| E::Conflict("Cannot merge into detached HEAD".into()))?
        .trim()
        .to_owned();
    if git::run(&t.repo, &["rev-parse", "--verify", "--quiet", "MERGE_HEAD"])?
        .status
        .success()
    {
        return Err(E::Conflict(
            "Main workspace already has an unfinished merge in progress".into(),
        ));
    }
    if !git::text(&t.repo, &["status", "--porcelain", "--untracked-files=no"])?.is_empty() {
        return Err(E::Conflict(
            "Main workspace has uncommitted changes; commit or stash first".into(),
        ));
    }
    let base = if m.base_commit.is_empty() {
        git::checked_oid(&t.path, "HEAD")?
    } else {
        m.base_commit.clone()
    };
    // No checkout or merge may ever stage through a graft. Restore the environment on every exit.
    let result = (|| -> Result<MergeReport> {
        graft::detach_env(t, &m)?;
        let tip = if let Some(sha) = target_commit {
            let branch_tip = git::checked_oid(&t.repo, &t.reference())?;
            let valid = git::oid(sha)
                && git::run(&t.repo, &["merge-base", "--is-ancestor", sha, &branch_tip])?
                    .status
                    .success();
            if !valid {
                return Err(E::Conflict(format!(
                    "Snapshot commit '{sha}' is not an ancestor of '{}'",
                    t.branch()
                )));
            }
            let main = git::checked_oid(&t.repo, "HEAD")?;
            history::guard_range(t, &main, sha, &extra)?;
            sha.to_owned()
        } else {
            snapshot(t, &extra)?;
            history::guard(t, &extra)?;
            git::checked_oid(&t.repo, &t.reference())?
        };
        let mut response = Merged {
            worktree_id: t.id.to_string(),
            merged: false,
            target_branch: branch,
            merge_commit: None,
            detail: "No new commits to merge".into(),
        };
        if git::run(&t.repo, &["merge-base", "--is-ancestor", &tip, "HEAD"])?
            .status
            .success()
        {
            return Ok(MergeReport {
                merged: response,
                conflicts: Vec::new(),
            });
        }
        let mut args = git_identity(t)?;
        args.extend([
            "merge".into(),
            "--no-ff".into(),
            "-m".into(),
            format!("Merge {}", t.branch()),
            tip,
        ]);
        let out = git::run(&t.repo, &args)?;
        if !out.status.success() {
            let combined = format!(
                "{}\n{}",
                String::from_utf8_lossy(&out.stdout),
                String::from_utf8_lossy(&out.stderr)
            );
            let conflicts = collect_conflicts(&t.repo, &combined);
            if git::run(&t.repo, &["rev-parse", "--quiet", "--verify", "MERGE_HEAD"])?
                .status
                .success()
            {
                git::text(&t.repo, &["merge", "--abort"])?;
            }
            let detail = String::from_utf8_lossy(if out.stderr.is_empty() {
                &out.stdout
            } else {
                &out.stderr
            })
            .trim()
            .to_owned();
            if target_commit.is_some() {
                response.detail = detail;
                return Ok(MergeReport {
                    merged: response,
                    conflicts,
                });
            }
            return Err(E::Conflict(detail));
        }
        response.merged = true;
        response.detail = "Merged cleanly".into();
        response.merge_commit = Some(git::checked_oid(&t.repo, "HEAD")?);
        Ok(MergeReport {
            merged: response,
            conflicts: Vec::new(),
        })
    })();
    ownership::active(t, true)?;
    graft::install(t, &base)?;
    result
}
