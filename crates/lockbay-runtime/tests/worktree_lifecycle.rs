use lockbay_runtime::worktrees::Worktree;
use std::{
    error::Error,
    fs, io,
    path::{Path, PathBuf},
    process::Command,
};
use tempfile::tempdir;

type Test = Result<(), Box<dyn Error>>;
fn git(root: &Path, args: &[&str]) -> io::Result<String> {
    let out = Command::new("git").args(args).current_dir(root).output()?;
    if !out.status.success() {
        return Err(io::Error::other(
            String::from_utf8_lossy(&out.stderr).into_owned(),
        ));
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().into())
}
fn seed(root: &Path) -> io::Result<()> {
    fs::create_dir_all(root)?;
    git(root, &["init", "-b", "main"])?;
    fs::write(root.join("note"), "base")?;
    git(root, &["add", "note"])?;
    git(
        root,
        &[
            "-c",
            "user.name=T",
            "-c",
            "user.email=t@local",
            "commit",
            "-m",
            "fixture",
        ],
    )?;
    fs::create_dir(root.join("node_modules"))?;
    fs::write(root.join("node_modules/keep"), "sentinel")?;
    fs::write(root.join(".env.local"), "fixture")?;
    Ok(())
}
fn link(source: &Path, dst: &Path) -> io::Result<()> {
    #[cfg(windows)]
    {
        junction::create(source, dst)
    }
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(source, dst)
    }
}
fn unlink(path: &Path) -> io::Result<()> {
    #[cfg(windows)]
    {
        fs::remove_dir(path)
    }
    #[cfg(unix)]
    {
        fs::remove_file(path)
    }
}
fn setup(root: &Path, id: &str) -> Result<(Worktree, PathBuf), Box<dyn Error>> {
    seed(root)?;
    let tree = Worktree::locate(root, &id.parse()?)?;
    tree.create(None)?;
    Ok((tree, root.join(".lockbay/worktrees").join(id)))
}

#[test]
fn new_layout_grafts_without_admin_and_only_detaches_pointers() -> Test {
    let tmp = tempdir()?;
    let repo = tmp.path().join("repo");
    let (t, w) = setup(&repo, "instance")?;
    assert!(same_file::is_same_file(
        w.join("node_modules"),
        repo.join("node_modules")
    )?);
    #[cfg(windows)]
    assert!(junction::exists(w.join("node_modules"))?);
    assert_eq!(fs::read(w.join(".env.local"))?, b"fixture");
    let m: serde_json::Value =
        serde_json::from_slice(&fs::read(repo.join(".lockbay/env-links/instance.json"))?)?;
    assert_eq!(m["links"], serde_json::json!(["node_modules"]));
    fs::create_dir(w.join("real"))?;
    link(&w.join("real"), &w.join("internal"))?;
    let outside = tmp.path().join("outside");
    fs::create_dir(&outside)?;
    fs::write(outside.join("keep"), "outside")?;
    link(&outside, &w.join("foreign"))?;
    assert!(t.remove().is_err());
    assert!(same_file::is_same_file(
        w.join("node_modules"),
        repo.join("node_modules")
    )?);
    assert_eq!(fs::read(outside.join("keep"))?, b"outside");
    unlink(&w.join("foreign"))?;
    assert!(t.remove()?.0.removed);
    assert!(!w.exists());
    assert_eq!(fs::read(repo.join("node_modules/keep"))?, b"sentinel");
    assert_eq!(fs::read(outside.join("keep"))?, b"outside");
    Ok(())
}

#[test]
fn foreign_registration_and_broken_backlink_are_never_deleted() -> Test {
    let tmp = tempdir()?;
    let repo = tmp.path().join("repo");
    let (t, w) = setup(&repo, "instance")?;
    let admin = PathBuf::from(git(&w, &["rev-parse", "--absolute-git-dir"])?);
    let original = fs::read(admin.join("gitdir"))?;
    fs::write(
        admin.join("gitdir"),
        repo.join(".git").to_string_lossy().as_bytes(),
    )?;
    assert!(t.remove().is_err());
    assert!(w.join("note").is_file());
    fs::write(admin.join("gitdir"), original)?;
    git(&w, &["switch", "-c", "foreign"])?;
    assert!(t.remove().is_err());
    assert!(w.join("note").is_file());
    git(&w, &["switch", "lockbay/instance"])?;
    let moved = tmp.path().join("relocated");
    unlink(&w.join("node_modules"))?;
    git(
        &repo,
        &[
            "worktree",
            "move",
            w.to_str().ok_or("invalid path")?,
            moved.to_str().ok_or("invalid path")?,
        ],
    )?;
    assert!(t.remove().is_err());
    assert_eq!(fs::read(moved.join("note"))?, b"base");
    Ok(())
}

#[test]
fn offline_recovery_needs_the_recorded_oid_and_does_not_prune_other_ids() -> Test {
    let tmp = tempdir()?;
    let repo = tmp.path().join("repo");
    let (t, w) = setup(&repo, "one")?;
    let other = Worktree::locate(&repo, &"two".parse()?)?;
    other.create(None)?;
    let w2 = repo.join(".lockbay/worktrees/two");
    let admin2 = PathBuf::from(git(&w2, &["rev-parse", "--absolute-git-dir"])?);
    let oid = git(&w, &["rev-parse", "HEAD"])?;
    let manifest = repo.join(".lockbay/env-links/one.json");
    let mut m: serde_json::Value = serde_json::from_slice(&fs::read(&manifest)?)?;
    for (path, name) in [(&w, "one-offline"), (&w2, "two-offline")] {
        unlink(&path.join("node_modules"))?;
        fs::rename(path, tmp.path().join(name))?;
    }
    for bad in ["", "0000000000000000000000000000000000000000"] {
        m["teardown_oid"] = bad.into();
        fs::write(&manifest, serde_json::to_vec(&m)?)?;
        assert!(t.remove().is_err());
        assert_eq!(git(&repo, &["rev-parse", "lockbay/one"])?, oid);
    }
    m["teardown_oid"] = oid.into();
    fs::write(&manifest, serde_json::to_vec(&m)?)?;
    assert!(t.remove()?.0.removed);
    assert!(t.remove()?.0.removed);
    assert!(admin2.join("gitdir").exists());
    assert!(git(&repo, &["rev-parse", "--verify", "lockbay/two"]).is_ok());
    assert_eq!(fs::read(tmp.path().join("one-offline/note"))?, b"base");
    Ok(())
}

#[test]
fn detached_ref_changes_corrupt_manifests_and_external_cache_alias_are_not_authority() -> Test {
    let tmp = tempdir()?;
    let repo = tmp.path().join("repo");
    let (t, w) = setup(&repo, "slot")?;
    let manifest = repo.join(".lockbay/env-links/slot.json");
    let original = fs::read(&manifest)?;
    fs::write(&manifest, br#"{"links":["../note"]}"#)?;
    assert!(t.remove().is_err());
    fs::write(&manifest, &original)?;
    let foreign = tmp.path().join("foreign-cache");
    fs::rename(repo.join("node_modules"), &foreign)?;
    link(&foreign, &repo.join("node_modules"))?;
    assert!(t.remove().is_err());
    assert_eq!(fs::read(foreign.join("keep"))?, b"sentinel");
    unlink(&repo.join("node_modules"))?;
    fs::rename(foreign, repo.join("node_modules"))?;
    git(&w, &["switch", "--detach"])?;
    let oid = git(&w, &["rev-parse", "HEAD"])?;
    git(
        &repo,
        &[
            "-c",
            "user.name=T",
            "-c",
            "user.email=t@local",
            "commit",
            "--allow-empty",
            "-m",
            "other",
        ],
    )?;
    git(
        &repo,
        &["update-ref", "refs/heads/lockbay/slot", "HEAD", &oid],
    )?;
    assert!(t.remove().is_err());
    assert!(w.join("note").is_file());
    git(
        &repo,
        &["update-ref", "refs/heads/lockbay/slot", &oid, "HEAD"],
    )?;
    assert!(t.remove()?.0.removed);
    git(&repo, &["branch", "lockbay/slot", "HEAD"])?;
    assert!(t.remove().is_err());
    assert_eq!(
        git(&repo, &["rev-parse", "lockbay/slot"])?,
        git(&repo, &["rev-parse", "HEAD"])?
    );
    git(
        &repo,
        &["symbolic-ref", "refs/heads/lockbay/slot", "refs/heads/main"],
    )?;
    assert!(t.remove().is_err());
    assert!(git(&repo, &["rev-parse", "--verify", "refs/heads/main"]).is_ok());
    Ok(())
}
