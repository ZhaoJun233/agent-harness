use super::{
    MAX_SKILL_BYTES, MAX_SKILLS_PER_TIER, SkillDocument, SkillError, SkillScope,
    parser::{parse_markdown_skill, parse_toml_skill},
    validate_skill_id,
};
use crate::files::sandbox::pointer;
use lockbay_core::ConfinedRelPath;
use std::{
    collections::BTreeSet,
    fs,
    io::{self, Read},
    path::Path,
};

fn check_safe_node(path: &Path, expect_dir: bool, label: &str) -> Result<bool, SkillError> {
    let meta = match fs::symlink_metadata(path) {
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(false),
        res => res.map_err(|_| SkillError::Invalid(format!("{label}: inaccessible path")))?,
    };
    if meta.is_symlink() || pointer(&meta) {
        return Err(SkillError::Invalid(format!(
            "{label}: symlink or reparse point rejected"
        )));
    }
    if (expect_dir && !meta.is_dir()) || (!expect_dir && !meta.is_file()) {
        return Err(SkillError::Invalid(format!(
            "{label}: unexpected path type"
        )));
    }
    if !expect_dir && meta.len() > MAX_SKILL_BYTES as u64 {
        return Err(SkillError::Invalid(format!(
            "{label}: exceeds {} KiB limit",
            MAX_SKILL_BYTES / 1024
        )));
    }
    Ok(true)
}

fn read_bounded_utf8(path: &Path, label: &str) -> Result<String, SkillError> {
    if !check_safe_node(path, false, label)? {
        return Err(SkillError::NotFound(label.to_owned()));
    }
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(0x0020_0000);
    }
    let mut raw = String::new();
    options
        .open(path)
        .and_then(|file| {
            file.take((MAX_SKILL_BYTES + 1) as u64)
                .read_to_string(&mut raw)
        })
        .map_err(|_| SkillError::Invalid(format!("{label}: unreadable UTF-8 file")))?;
    if raw.len() > MAX_SKILL_BYTES {
        return Err(SkillError::Invalid(format!(
            "{label}: exceeds {} KiB limit",
            MAX_SKILL_BYTES / 1024
        )));
    }
    Ok(raw)
}

pub(super) fn load_user_skills(data_dir: &Path) -> Result<Vec<SkillDocument>, SkillError> {
    check_safe_node(data_dir, true, "data directory")?;
    let dir = data_dir.join("skills.d");
    if !check_safe_node(&dir, true, "skills.d")? {
        return Ok(Vec::new());
    }
    let mut entries = Vec::new();
    let mut seen = BTreeSet::new();
    for item in fs::read_dir(&dir)? {
        let entry = item?;
        let path = entry.path();
        let meta = fs::symlink_metadata(&path)?;
        if meta.is_symlink() || pointer(&meta) {
            return Err(SkillError::Invalid("skills.d: symlink rejected".into()));
        }
        let file_name = entry
            .file_name()
            .into_string()
            .map_err(|_| SkillError::Invalid("skills.d: non-UTF-8 entry".into()))?;
        if entries.len() >= MAX_SKILLS_PER_TIER {
            return Err(SkillError::Invalid(format!(
                "skills.d: exceeds limit {MAX_SKILLS_PER_TIER}"
            )));
        }
        let (id, doc) = if meta.is_file() {
            let id = file_name.strip_suffix(".toml").ok_or_else(|| {
                SkillError::Invalid("skills.d: expected <id>.toml or <id>/SKILL.md".into())
            })?;
            validate_skill_id(id)?;
            let raw = read_bounded_utf8(&path, id)?;
            (id.to_owned(), parse_toml_skill(id, &raw, SkillScope::User)?)
        } else if meta.is_dir() {
            validate_skill_id(&file_name)?;
            let skill_md = path.join("SKILL.md");
            let raw = read_bounded_utf8(&skill_md, &file_name)?;
            (
                file_name.clone(),
                parse_markdown_skill(&file_name, &raw, SkillScope::User)?,
            )
        } else {
            return Err(SkillError::Invalid(
                "skills.d: unexpected entry type".into(),
            ));
        };
        if !seen.insert(id.to_ascii_lowercase()) {
            return Err(SkillError::Invalid(format!(
                "skills.d: duplicate skill id '{id}'"
            )));
        }
        entries.push(doc);
    }
    Ok(entries)
}

pub(super) fn load_project_skills(workspace_root: &Path) -> Result<Vec<SkillDocument>, SkillError> {
    let canon_root = dunce::canonicalize(workspace_root)?;
    let lockbay_dir = canon_root.join(".lockbay");
    if !check_safe_node(&lockbay_dir, true, ".lockbay")? {
        return Ok(Vec::new());
    }
    let skills_dir = lockbay_dir.join("skills");
    if !check_safe_node(&skills_dir, true, ".lockbay/skills")? {
        return Ok(Vec::new());
    }
    let canon_skills = dunce::canonicalize(&skills_dir)?;
    let mut entries = Vec::new();
    let mut seen = BTreeSet::new();
    for item in fs::read_dir(&skills_dir)? {
        let entry = item?;
        let name = entry
            .file_name()
            .into_string()
            .map_err(|_| SkillError::Invalid(".lockbay/skills: non-UTF-8 directory".into()))?;
        validate_skill_id(&name)?;
        if entries.len() >= MAX_SKILLS_PER_TIER {
            return Err(SkillError::Invalid(format!(
                ".lockbay/skills: exceeds limit {MAX_SKILLS_PER_TIER}"
            )));
        }
        let rel: ConfinedRelPath = format!("{name}/SKILL.md").parse().map_err(|_| {
            SkillError::Invalid(format!(".lockbay/skills/{name}: confined path rejected"))
        })?;
        check_safe_node(&entry.path(), true, &name)?;
        let skill_md = canon_skills.join(rel.as_str());
        if !check_safe_node(&skill_md, false, rel.as_str())? {
            continue;
        }
        let resolved = dunce::canonicalize(&skill_md)?;
        if !resolved.starts_with(&canon_skills) {
            return Err(SkillError::Invalid(format!(
                "{name}: path escapes project skills root"
            )));
        }
        if !seen.insert(name.to_ascii_lowercase()) {
            return Err(SkillError::Invalid(format!(
                ".lockbay/skills: duplicate id '{name}'"
            )));
        }
        let raw = read_bounded_utf8(&skill_md, rel.as_str())?;
        entries.push(parse_markdown_skill(&name, &raw, SkillScope::Project)?);
    }
    Ok(entries)
}
