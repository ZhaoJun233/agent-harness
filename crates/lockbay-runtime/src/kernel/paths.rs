use std::{
    io,
    path::{Component, Path, PathBuf},
};

pub const MAX_REFERENCE_DIRS: usize = 8;

#[derive(Debug, thiserror::Error)]
pub enum PathPolicyError {
    #[error("path is not an accessible directory: {0}")]
    NotDirectory(String),
    #[error("reference directory points to sensitive or disallowed path: {0}")]
    SensitiveReferenceDir(String),
    #[error("reference directory overlaps writable workspace root: {0}")]
    OverlapsWorkspace(String),
    #[error("at most {MAX_REFERENCE_DIRS} reference directories are allowed")]
    TooManyReferenceDirs,
    #[error("write blocked in read-only reference directory: {0}")]
    ReadOnlyReferenceDir(String),
    #[error("path escapes active workspace sandbox: {0}")]
    OutsideWorkspace(String),
    #[error(transparent)]
    Io(#[from] io::Error),
}

/// 经 `dunce::canonicalize` 规范化并校验非敏感系统目录的只读参考目录。
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct CanonicalReadOnlyPath(PathBuf);

impl CanonicalReadOnlyPath {
    pub fn resolve(raw: &Path, workspace_root: &Path) -> Result<Self, PathPolicyError> {
        if raw.as_os_str().is_empty() {
            return Err(PathPolicyError::NotDirectory("<empty>".into()));
        }
        let canon_ws = dunce::canonicalize(workspace_root)?;
        let canon = dunce::canonicalize(raw)
            .map_err(|_| PathPolicyError::NotDirectory(raw.display().to_string()))?;
        if !canon.is_dir() {
            return Err(PathPolicyError::NotDirectory(canon.display().to_string()));
        }
        if is_sensitive_system_dir(&canon) {
            return Err(PathPolicyError::SensitiveReferenceDir(
                canon.display().to_string(),
            ));
        }
        if canon == canon_ws || canon_ws.starts_with(&canon) {
            return Err(PathPolicyError::OverlapsWorkspace(
                canon.display().to_string(),
            ));
        }
        Ok(Self(canon))
    }

    pub fn as_path(&self) -> &Path {
        &self.0
    }
}

#[derive(Clone, Debug)]
pub struct PathScope {
    workspace_root: PathBuf,
    reference_dirs: Vec<CanonicalReadOnlyPath>,
}

impl PathScope {
    pub fn new(
        workspace_root: &Path,
        reference_dirs: Vec<CanonicalReadOnlyPath>,
    ) -> Result<Self, PathPolicyError> {
        if reference_dirs.len() > MAX_REFERENCE_DIRS {
            return Err(PathPolicyError::TooManyReferenceDirs);
        }
        let canon_ws = dunce::canonicalize(workspace_root)?;
        if !canon_ws.is_dir() {
            return Err(PathPolicyError::NotDirectory(
                canon_ws.display().to_string(),
            ));
        }
        for dir in &reference_dirs {
            if dir.as_path() == canon_ws || canon_ws.starts_with(dir.as_path()) {
                return Err(PathPolicyError::OverlapsWorkspace(
                    dir.as_path().display().to_string(),
                ));
            }
        }
        Ok(Self {
            workspace_root: canon_ws,
            reference_dirs,
        })
    }

    pub fn workspace_root(&self) -> &Path {
        &self.workspace_root
    }

    pub fn reference_dirs(&self) -> &[CanonicalReadOnlyPath] {
        &self.reference_dirs
    }

    pub fn is_in_reference_dir(&self, candidate: &Path) -> bool {
        let Some(resolved) = self.resolve_candidate(candidate) else {
            return false;
        };
        self.reference_dirs
            .iter()
            .any(|dir| resolved.starts_with(dir.as_path()))
    }

    pub fn is_in_workspace(&self, candidate: &Path) -> bool {
        self.resolve_candidate(candidate)
            .is_some_and(|resolved| resolved.starts_with(&self.workspace_root))
    }

    pub fn can_read(&self, candidate: &Path) -> bool {
        self.is_in_workspace(candidate) || self.is_in_reference_dir(candidate)
    }

    /// 写路径强校验：优先阻断只读 `reference_dirs`，再强制限制位于主工作区/Worktree 内。
    pub fn check_write(&self, candidate: &Path) -> Result<PathBuf, PathPolicyError> {
        let Some(resolved) = self.resolve_candidate(candidate) else {
            return Err(PathPolicyError::OutsideWorkspace(
                candidate.display().to_string(),
            ));
        };
        if self
            .reference_dirs
            .iter()
            .any(|dir| resolved.starts_with(dir.as_path()))
        {
            return Err(PathPolicyError::ReadOnlyReferenceDir(
                resolved.display().to_string(),
            ));
        }
        if !resolved.starts_with(&self.workspace_root) {
            return Err(PathPolicyError::OutsideWorkspace(
                resolved.display().to_string(),
            ));
        }
        Ok(resolved)
    }

    fn resolve_candidate(&self, candidate: &Path) -> Option<PathBuf> {
        if candidate.as_os_str().is_empty() {
            return None;
        }
        let joined = if candidate.is_absolute() {
            candidate.to_path_buf()
        } else {
            self.workspace_root.join(candidate)
        };
        resolve_physical(&joined)
    }
}

pub(crate) fn resolve_physical(path: &Path) -> Option<PathBuf> {
    let mut ancestor = path;
    let mut tail = Vec::new();
    loop {
        match dunce::canonicalize(ancestor) {
            Ok(mut resolved) => {
                for part in tail.into_iter().rev() {
                    resolved.push(part);
                }
                return Some(resolved);
            }
            Err(err)
                if err.kind() == io::ErrorKind::NotFound
                    && ancestor
                        .symlink_metadata()
                        .is_err_and(|e| e.kind() == io::ErrorKind::NotFound) =>
            {
                let Some(Component::Normal(name)) = ancestor.components().next_back() else {
                    return None;
                };
                tail.push(name.to_os_string());
                ancestor = ancestor.parent()?;
            }
            Err(_) => return None,
        }
    }
}

fn is_sensitive_system_dir(canon: &Path) -> bool {
    if canon.parent().is_none() {
        return true;
    }
    let normals: Vec<String> = canon
        .components()
        .filter_map(|c| match c {
            Component::Normal(s) => Some(s.to_string_lossy().to_ascii_lowercase()),
            _ => None,
        })
        .collect();
    if normals
        .iter()
        .any(|seg| matches!(seg.as_str(), ".ssh" | ".gnupg" | ".aws" | ".lockbay"))
    {
        return true;
    }
    if cfg!(windows) {
        matches!(
            normals.first().map(String::as_str),
            Some("windows" | "program files" | "program files (x86)" | "programdata")
        )
    } else {
        matches!(
            normals.first().map(String::as_str),
            Some("etc" | "proc" | "sys" | "dev" | "root" | "boot" | "sbin" | "run")
        )
    }
}
