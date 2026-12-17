use super::*;
use crate::artifacts::Result;

impl Terminals {
    /// 为 Agent OS 进程开通动态 PTY/日志通道与只读回看缓存，不占用旧固定槽位或编排互斥锁。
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
        Ok(())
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
