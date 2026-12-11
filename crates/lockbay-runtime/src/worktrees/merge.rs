use super::{Merged, Worktree, diff, git, graft, history, manifest, ownership};
use crate::artifacts::{ArtifactError as E, Result};

fn git_identity(t: &Worktree) -> Result<Vec<String>> {
    if ["user.name", "user.email"]
        .iter()
        .all(|k| git::text(&t.repo, &["config", k]).is_ok_and(|s| !s.trim().is_empty()))
    {
        return Ok(vec![]);
    }
    Ok([
        "-c",
        "user.name=Agent Harness",
        "-c",
        "user.email=harness@localhost",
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
                format!("chore(harness): snapshot {}", t.id),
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
    let result = (|| -> Result<Merged> {
        graft::detach_env(t, &m)?;
        snapshot(t, &extra)?;
        history::guard(t, &extra)?;
        let tip = git::checked_oid(&t.repo, &t.reference())?;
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
            return Ok(response);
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
            if git::run(&t.repo, &["rev-parse", "--quiet", "--verify", "MERGE_HEAD"])?
                .status
                .success()
            {
                git::text(&t.repo, &["merge", "--abort"])?;
            }
            let err = if out.stderr.is_empty() {
                out.stdout
            } else {
                out.stderr
            };
            return Err(E::Conflict(String::from_utf8_lossy(&err).trim().into()));
        }
        response.merged = true;
        response.detail = "Merged cleanly".into();
        response.merge_commit = Some(git::checked_oid(&t.repo, "HEAD")?);
        Ok(response)
    })();
    ownership::active(t, true)?;
    graft::install(t, &base)?;
    result
}
