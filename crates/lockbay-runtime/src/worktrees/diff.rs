use super::{Diff, DiffFile, Worktree, git, manifest};
use crate::artifacts::{ArtifactError as E, Result};
use cap_fs_ext::{DirExt, FollowSymlinks, OpenOptionsFollowExt};
use cap_std::{
    ambient_authority,
    fs::{Dir, OpenOptions},
};
use std::{collections::BTreeSet, io::Read, path::Path};

const LIMIT: usize = 2 * 1024 * 1024;
const FILE_LIMIT: usize = 512 * 1024;

pub(super) fn protected(path: &str, extra: &[String]) -> bool {
    let lower = path.replace('\\', "/").to_lowercase();
    lower.split('/').any(|p| {
        matches!(p, ".git" | ".harness" | ".lockbay" | "node_modules")
            || lockbay_core::git_sensitive_name(p)
    }) || extra.iter().any(|x| {
        let x = x.to_lowercase();
        lower == x || lower.strip_prefix(&x).is_some_and(|s| s.starts_with('/'))
    })
}

fn unquote(s: &str) -> String {
    let s = s.trim_end_matches('\t');
    if !s.starts_with('"') || !s.ends_with('"') {
        return s.into();
    }
    let mut bytes = Vec::new();
    let mut iter = s.as_bytes()[1..s.len() - 1].iter().copied();
    while let Some(c) = iter.next() {
        if c != b'\\' {
            bytes.push(c);
            continue;
        }
        let Some(c) = iter.next() else { break };
        let b = match c {
            b'n' => b'\n',
            b'r' => b'\r',
            b't' => b'\t',
            b'0'..=b'3' => {
                let a = iter.next().unwrap_or(b'0');
                let b = iter.next().unwrap_or(b'0');
                (c - b'0') * 64 + (a & 7) * 8 + (b & 7)
            }
            _ => c,
        };
        bytes.push(b);
    }
    String::from_utf8_lossy(&bytes).into()
}

fn stat(block: &str) -> DiffFile {
    let mut lines = block.lines();
    let header = lines.next().unwrap_or("").trim_start_matches("diff --git ");
    let mut path = header
        .rsplit_once(" b/")
        .map_or(header, |(_, p)| p)
        .to_owned();
    let (mut adds, mut dels, mut hunk) = (0, 0, false);
    let mut status = "modified";
    for ln in lines {
        if ln.starts_with("@@ ") {
            hunk = true;
        } else if hunk {
            adds += usize::from(ln.starts_with('+'));
            dels += usize::from(ln.starts_with('-'));
        } else if ln.starts_with("new file mode") {
            status = "added"
        } else if ln.starts_with("deleted file mode") {
            status = "deleted"
        } else if let Some(n) = ln.strip_prefix("rename to ") {
            status = "renamed";
            path = unquote(n);
        } else if let Some(n) = ln.strip_prefix("+++ ").or_else(|| ln.strip_prefix("--- "))
            && n != "/dev/null"
        {
            let decoded = unquote(n);
            path = decoded.get(2..).unwrap_or(&decoded).into();
        }
    }
    DiffFile {
        path,
        additions: adds,
        deletions: dels,
        status,
    }
}

fn untracked(t: &Worktree, rel: &str) -> Result<String> {
    let p = Path::new(rel);
    let Some(name) = p.file_name() else {
        return Ok(String::new());
    };
    let mut dir = Dir::open_ambient_dir(&t.path, ambient_authority())?;
    for part in p.parent().unwrap_or(Path::new("")).components() {
        let std::path::Component::Normal(s) = part else {
            return Ok(String::new());
        };
        let Ok(d) = dir.open_dir_nofollow(s) else {
            return Ok(String::new());
        };
        dir = d;
    }
    let mut o = OpenOptions::new();
    o.read(true).follow(FollowSymlinks::No);
    #[cfg(unix)]
    {
        use cap_fs_ext::OpenOptionsExt;
        o.custom_flags(libc::O_NONBLOCK);
    }
    let Ok(f) = dir.open_with(name, &o) else {
        return Ok(String::new());
    };
    if !f.metadata()?.is_file() {
        return Ok(String::new());
    }
    let mut bytes = Vec::new();
    f.take(FILE_LIMIT as u64 + 1).read_to_end(&mut bytes)?;
    let prefix = format!("diff --git a/{rel} b/{rel}\nnew file mode 100644\n");
    if bytes.len() > FILE_LIMIT || bytes.contains(&0) {
        return Ok(format!(
            "{prefix}Binary files /dev/null and b/{rel} differ\n"
        ));
    }
    let mut text = format!("{prefix}--- /dev/null\n+++ b/{rel}\n");
    let src = String::from_utf8_lossy(&bytes);
    let lines: Vec<_> = crate::files::sandbox::lines(&src).collect();
    if !lines.is_empty() {
        text.push_str(&format!("@@ -0,0 +1,{} @@\n", lines.len()));
        for line in lines {
            text.push('+');
            text.push_str(line);
            text.push('\n');
        }
    }
    Ok(text)
}

pub(super) fn read(t: &Worktree) -> Result<Diff> {
    let m = manifest::load(t)?;
    let ignored = manifest::exclusions(t, m.as_ref())?;
    let base = match m
        .as_ref()
        .map(|m| m.base_commit.as_str())
        .filter(|s| !s.is_empty())
    {
        Some(s) => s.into(),
        None => git::checked_oid(&t.path, "HEAD")?,
    };
    let mut excluded = BTreeSet::from([
        ".harness".to_owned(),
        ".lockbay".to_owned(),
        "node_modules".to_owned(),
    ]);
    // Include deleted paths at the base: working-tree ls-files alone misses staged deletions.
    for listing in [
        git::text(&t.path, &["ls-files", "-z"])?,
        git::text(&t.path, &["ls-tree", "--name-only", "-r", "-z", &base])?,
    ] {
        for rel in listing.split('\0').filter(|s| !s.is_empty()) {
            if protected(rel, &ignored) {
                excluded.insert(rel.into());
            }
        }
    }
    excluded.extend(ignored.iter().cloned());
    let mut args = vec![
        "diff".into(),
        "--no-ext-diff".into(),
        "--no-textconv".into(),
        base.clone(),
        "--".into(),
        ".".into(),
    ];
    args.extend(excluded.iter().map(|s| format!(":(literal,exclude){s}")));
    let out = git::run_diff(&t.path, &args)?;
    if !out.status.success() {
        return Err(E::Git(String::from_utf8_lossy(&out.stderr).trim().into()));
    }
    let mut diff = String::from_utf8_lossy(&out.stdout).into_owned();
    if diff.len() > LIMIT {
        diff.truncate(diff.floor_char_boundary(LIMIT));
        if let Some(idx) = diff.rfind('\n') {
            diff.truncate(idx + 1);
        }
        diff.push_str("\n... [diff truncated]\n");
    }
    for rel in git::text(
        &t.path,
        &["ls-files", "--others", "--exclude-standard", "-z"],
    )?
    .split('\0')
    .filter(|p| !p.is_empty() && !protected(p, &ignored))
    {
        let rendered = untracked(t, rel)?;
        if diff.len() + rendered.len() > LIMIT {
            break;
        }
        diff.push_str(&rendered);
    }
    let mut starts = Vec::new();
    if diff.starts_with("diff --git ") {
        starts.push(0);
    }
    starts.extend(diff.match_indices("\ndiff --git ").map(|(i, _)| i + 1));
    starts.push(diff.len());
    let files = starts
        .windows(2)
        .map(|ix| stat(&diff[ix[0]..ix[1]]))
        .collect();
    Ok(Diff {
        worktree_id: t.id.to_string(),
        base_commit: Some(base),
        diff,
        files,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn large_git_diff_drains_and_preserves_truncation_marker() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let repo = dir.path();
        assert!(git::run(repo, &["init", "-b", "main"])?.status.success());
        fs::write(repo.join("big.txt"), "seed\n")?;
        git::text(repo, &["add", "big.txt"])?;
        git::text(
            repo,
            &[
                "-c",
                "user.name=Lockbay",
                "-c",
                "user.email=test@lockbay.local",
                "commit",
                "-m",
                "init",
            ],
        )?;
        let id: lockbay_core::SafeId = "diff-trunc".parse().map_err(|_| E::Invalid("id".into()))?;
        let wt = Worktree::locate(repo, &id)?;
        wt.create(None)?;
        let payload = format!("{}\n", "A".repeat(120)).repeat(22_000);
        assert!(payload.len() > LIMIT + 128 * 1024);
        fs::write(wt.path.join("big.txt"), payload)?;
        let result = read(&wt)?;
        assert!(result.diff.contains("... [diff truncated]"));
        assert!(result.diff.len() <= LIMIT + 64);
        assert_eq!(result.files.len(), 1);
        assert_eq!(result.files[0].path, "big.txt");
        Ok(())
    }
}
