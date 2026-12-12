use super::{
    Worktree, git, layout,
    manifest::{self, Manifest},
    ownership::{self, Registration},
    pointers::{self, VerifiedPointers},
};
use crate::artifacts::{ArtifactError as E, Result};
use cap_fs_ext::DirExt;
use cap_std::{ambient_authority, fs::Dir};
use std::{io, path::Path, time::Duration};

fn changed(t: &Worktree) -> E {
    E::Conflict(format!("Branch '{}' changed during teardown", t.branch()))
}

fn check_oid(t: &Worktree, expected: Option<&str>) -> Result<()> {
    if ownership::branch_oid(t)?.as_deref() != expected {
        return Err(changed(t));
    }
    Ok(())
}

fn release_ref(t: &Worktree, expected: Option<&str>) -> Result<()> {
    let reg = ownership::registration(t)?;
    if reg.found || reg.elsewhere || layout::exists(&t.path)? {
        return Err(E::Conflict(format!(
            "Git has not released worktree '{}'",
            t.id
        )));
    }
    check_oid(t, expected)?;
    if let Some(oid) = expected {
        let out = git::run(
            &t.repo,
            &["update-ref", "--no-deref", "-d", &t.reference(), oid],
        )?;
        if !out.status.success() {
            return Err(changed(t));
        }
    }
    check_oid(t, None)?;
    manifest::erase(t)
}

fn remove_registered(proof: VerifiedPointers<'_>) -> Result<Option<String>> {
    let (t, root) = proof.into_parts();
    let location = t
        .path
        .to_str()
        .ok_or_else(|| E::Conflict("Invalid worktree path".into()))?;
    // A cap-std directory handle denies delete sharing on Windows. Git needs to remove it.
    drop(root);
    let out = git::run(&t.repo, &["worktree", "remove", "--force", location])?;
    Ok((!out.status.success()).then(|| String::from_utf8_lossy(&out.stderr).trim().to_owned()))
}

fn remove_residue(proof: VerifiedPointers<'_>) -> Result<()> {
    let (_, root) = proof.into_parts();
    root.remove_open_dir_all()?;
    Ok(())
}

struct Anchor {
    identity: same_file::Handle,
    oid: Option<String>,
    branch: Option<String>,
}

impl Anchor {
    fn verify<'a>(&self, t: &'a Worktree, partial: bool) -> Result<VerifiedPointers<'a>> {
        layout::guard(t)?;
        let root = Dir::open_ambient_dir(&t.repo, ambient_authority())?
            .open_dir_nofollow(t.zone)?
            .open_dir_nofollow("worktrees")?
            .open_dir_nofollow(t.id.to_string())?;
        if same_file::Handle::from_file(root.try_clone()?.into_std_file())? != self.identity {
            return Err(E::Conflict(
                "Worktree directory changed during teardown".into(),
            ));
        }
        let valid = if partial {
            let r = ownership::registration(t)?;
            !r.found && !r.elsewhere && !layout::exists(&t.path.join(".git"))?
        } else {
            ownership::active(t, true)?.branch == self.branch
        };
        if !valid {
            return Err(E::Conflict(
                "Worktree registration changed during teardown".into(),
            ));
        }
        check_oid(t, self.oid.as_deref())?;
        pointers::verify(t, root)
    }
}

fn absent(t: &Worktree, reg: Registration, m: Option<Manifest>, oid: Option<&str>) -> Result<()> {
    if reg.locked
        || reg.elsewhere
        || (reg.found && !reg.prunable)
        || reg.branch.as_ref().is_some_and(|b| b != &t.reference())
    {
        return Err(E::Conflict(format!(
            "Worktree '{}' is offline but still registered",
            t.id
        )));
    }
    if let Some(oid) = oid
        && m.as_ref()
            .is_none_or(|m| m.worktree_id != t.id.to_string() || m.teardown_oid != oid)
    {
        return Err(E::Conflict(if m.is_some() {
            format!("Cannot verify Lockbay ownership of branch '{}'", t.branch())
        } else {
            format!("Git branch '{}' still exists", t.branch())
        }));
    }
    if reg.found {
        super::prunable::forget(t, oid)?;
    }
    release_ref(t, oid)
}

pub(super) fn remove(t: &Worktree) -> Result<()> {
    let reg = ownership::registration(t)?;
    let m = manifest::load(t)?;
    let oid = ownership::branch_oid(t)?;
    if !layout::exists(&t.path)? {
        return absent(t, reg, m, oid.as_deref());
    }
    if !reg.found {
        return Err(E::Conflict(format!(
            "Worktree directory '{}' is not registered",
            t.path.display()
        )));
    }
    let verified = ownership::active(t, true)?;
    let anchor = Anchor {
        identity: same_file::Handle::from_path(&t.path)?,
        oid,
        branch: verified.branch,
    };
    let mut m = m.unwrap_or(Manifest {
        links_known: false,
        ..Default::default()
    });
    if !m.teardown_oid.is_empty() && anchor.oid.as_deref() != Some(&m.teardown_oid) {
        return Err(changed(t));
    }
    if anchor.branch.is_none()
        && let Some(oid) = &anchor.oid
        && (!m.branch_owned
            || !git::run(&t.path, &["merge-base", "--is-ancestor", oid, "HEAD"])?
                .status
                .success())
    {
        return Err(E::Conflict(format!(
            "Cannot verify ownership of detached worktree '{}'",
            t.id
        )));
    }
    let mut partial = false;
    let mut error = String::new();
    for delay in [0, 80, 160, 240, 320] {
        if delay > 0 {
            std::thread::sleep(Duration::from_millis(delay));
        }
        layout::guard(t)?;
        if !layout::exists(&t.path)? {
            break;
        }
        if same_file::Handle::from_path(&t.path)? != anchor.identity {
            return Err(E::Conflict(format!(
                "Worktree '{}' registration changed during teardown",
                t.id
            )));
        }
        check_oid(t, anchor.oid.as_deref())?;
        if partial {
            let r = ownership::registration(t)?;
            if r.found || r.elsewhere || layout::exists(&t.path.join(".git"))? {
                return Err(E::Conflict(
                    "Worktree registration changed during teardown".into(),
                ));
            }
            pointers::detach(t, &m, false)?;
            match remove_residue(anchor.verify(t, true)?) {
                Ok(()) => break,
                Err(E::Io(e)) => error = e.to_string(),
                Err(e) => return Err(e),
            };
            continue;
        }
        if ownership::active(t, true)?.branch != anchor.branch {
            return Err(E::Conflict(
                "Worktree branch changed during teardown".into(),
            ));
        }
        pointers::detach(t, &m, true)?;
        m.worktree_id = t.id.to_string();
        m.teardown_oid = anchor.oid.clone().unwrap_or_default();
        manifest::save(t, &m)?;
        match remove_registered(anchor.verify(t, false)?)? {
            None => break,
            Some(detail) => error = detail,
        }
        partial = layout::exists(&t.path)? && !layout::exists(&t.path.join(".git"))?;
    }
    if layout::exists(&t.path)? {
        return Err(E::Conflict(error));
    }
    release_ref(t, anchor.oid.as_deref())
}

pub(super) fn init_dirs(repo: &Path, zone: &str) -> Result<()> {
    let mut dir = Dir::open_ambient_dir(repo, ambient_authority())?;
    for name in [zone, "worktrees"] {
        match dir.create_dir(name) {
            Err(e) if e.kind() != io::ErrorKind::AlreadyExists => return Err(e.into()),
            _ => (),
        }
        dir = dir.open_dir_nofollow(name)?;
    }
    Ok(())
}
