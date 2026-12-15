use super::{
    SkillDocument, SkillError, SkillIndex, SkillSummary, builtin::builtin_skills,
    disclosure::render_index_json, loader, validate_skill_id,
};
use std::{collections::BTreeMap, path::Path};

#[derive(Clone, Debug)]
pub struct SkillRegistry {
    docs: BTreeMap<String, SkillDocument>,
}

impl SkillRegistry {
    /// 三层零破坏加载共享 Skills，优先级：`Project > User > Builtin`。
    pub fn load(data_dir: &Path, workspace_root: Option<&Path>) -> Result<Self, SkillError> {
        let mut docs = BTreeMap::new();
        for doc in builtin_skills() {
            docs.insert(doc.id.clone(), doc);
        }
        for doc in loader::load_user_skills(data_dir)? {
            docs.insert(doc.id.clone(), doc);
        }
        if let Some(root) = workspace_root {
            for doc in loader::load_project_skills(root)? {
                docs.insert(doc.id.clone(), doc);
            }
        }
        Ok(Self { docs })
    }

    pub fn summaries(&self) -> Vec<SkillSummary> {
        self.docs.values().map(SkillDocument::summary).collect()
    }

    pub fn index(&self) -> SkillIndex {
        SkillIndex {
            version: 1,
            skills: self.summaries(),
        }
    }

    /// 渐进式披露：仅在调用方显式按合法 ID 请求时返回完整正文。
    pub fn read_skill(&self, id: &str) -> Result<&SkillDocument, SkillError> {
        validate_skill_id(id)?;
        self.docs
            .get(id)
            .ok_or_else(|| SkillError::NotFound(id.to_owned()))
    }

    pub fn render_index_json(&self) -> Result<String, SkillError> {
        render_index_json(&self.index())
    }
}
