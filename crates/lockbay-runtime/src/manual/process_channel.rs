use super::*;
use crate::artifacts::Result;
use std::{
    collections::HashSet,
    sync::{LazyLock, Mutex},
};

static RUNNING: LazyLock<Mutex<HashSet<String>>> = LazyLock::new(|| Mutex::new(HashSet::new()));

pub(super) fn is_running(id: &str) -> bool {
    RUNNING
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .contains(id)
}

pub(super) fn clear_state(id: &str) {
    RUNNING.lock().unwrap_or_else(|e| e.into_inner()).remove(id);
}

impl Terminals {
    /// 为 Agent OS 进程开通动态 PTY/日志通道与只读回看缓存，并显式标记为运行中（>128 回收受保护）。
    pub fn open_process_channel(&self, id: &SafeId) -> Result<()> {
        let mut state = self.state();
        if self.is_closed() {
            return Err(E::Conflict("Workspace is closing".into()));
        }
        let key = id.to_string();
        let ch = state.channel(&key)?;
        if ch.review.is_none() {
            ch.review = Some(review::History::default());
        }
        RUNNING
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(key);
        Ok(())
    }

    /// 显式标记内核进程通道已结束，允许 >128 回收时淘汰；运行中的内核 Root 绝不调用此方法。
    pub fn mark_process_channel_ended(&self, id: &SafeId) {
        clear_state(&id.to_string());
    }

    pub fn push_process_output(&self, id: &SafeId, text: String) {
        if text.is_empty() {
            return;
        }
        let text = crate::kernel::redaction::redact_text(&text);
        let mut state = self.state();
        if self.is_closed() {
            return;
        }
        let key = id.to_string();
        if let Ok(ch) = state.channel(&key) {
            if let Some(review) = ch.review.as_mut() {
                review.append(&text);
            }
            ch.append(text);
        }
    }

    pub fn read_process_log(&self, id: &SafeId) -> Option<(String, bool)> {
        let state = self.state();
        if self.is_closed() {
            return None;
        }
        let ch = state.channels.get(&id.to_string())?;
        let text: String = ch.history.chunks.iter().cloned().collect();
        Some((text, ch.history.is_truncated()))
    }
}
