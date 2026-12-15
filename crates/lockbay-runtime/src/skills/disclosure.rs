use super::{SkillError, SkillIndex};
use crate::files::sandbox::pointer;
use std::{fs, io::Write, path::Path};

pub fn render_index_json(index: &SkillIndex) -> Result<String, SkillError> {
    serde_json::to_string_pretty(index)
        .map_err(|err| SkillError::Invalid(format!("failed to serialize skill index: {err}")))
}

/// 生成供进程启动注入的极简目录摘要，避免全量正文挤占上下文窗口。
pub fn render_launch_prompt(index: &SkillIndex) -> String {
    let mut out = String::from(
        "Available Lockbay skills (call `lockbay kernel skill read <id>` only when needed):\n",
    );
    for skill in &index.skills {
        out.push_str("- ");
        out.push_str(&skill.id);
        out.push_str(" (");
        out.push_str(&skill.name);
        out.push_str("): ");
        out.push_str(&skill.trigger_summary);
        out.push('\n');
    }
    out
}

/// 原子写入只读索引 JSON 文件，拒绝符号链接目标并在失败时清理临时文件。
pub fn write_index_file(index: &SkillIndex, path: &Path) -> Result<(), SkillError> {
    if let Ok(meta) = fs::symlink_metadata(path)
        && (meta.is_symlink() || pointer(&meta))
    {
        return Err(SkillError::Invalid(
            "refusing to write skill index over symlink".into(),
        ));
    }
    let payload = render_index_json(index)?;
    let Some(parent) = path.parent() else {
        return Err(SkillError::Invalid(
            "index path missing parent directory".into(),
        ));
    };
    fs::create_dir_all(parent)?;
    let tmp = parent.join(format!(
        ".skills-index.{}.tmp",
        uuid::Uuid::new_v4().simple()
    ));
    let write_res = (|| -> Result<(), SkillError> {
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp)?;
        file.write_all(payload.as_bytes())?;
        file.sync_all()?;
        drop(file);
        fs::rename(&tmp, path)?;
        Ok(())
    })();
    if write_res.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    write_res
}
