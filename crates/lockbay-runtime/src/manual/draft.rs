use super::{Channel, State};

// These are UI-only sequences. Never forward cursor editing, an unchecked Enter,
// or a partly composed line to the operating-system shell.
const RESTORE_CLEAR: &str = "\x1b8\x1b[J";
fn render(before: &[char], after: &[char]) -> String {
    if before.is_empty() && after.is_empty() {
        return String::new();
    }
    let before = &before[before.len().saturating_sub(512)..];
    let mut view = String::from("\x1b7");
    view.extend(before);
    if !after.is_empty() {
        view.extend(after.iter().rev().take(512));
        view.push_str("\x1b8");
        view.extend(before);
    }
    view
}
impl Channel {
    pub(super) fn paint(&self, text: &str) -> String {
        if self.overlay.is_empty() {
            return text.into();
        }
        format!("{RESTORE_CLEAR}{text}{}", self.overlay)
    }
    fn replace_overlay(&mut self, new: String) {
        if new != self.overlay {
            let clear = if self.overlay.is_empty() {
                ""
            } else {
                RESTORE_CLEAR
            };
            let _ = self.tx.send(format!("{clear}{new}"));
            self.overlay = new;
        }
    }
}
impl State {
    pub(super) fn clear_draft(&mut self, id: &str) {
        if let Some(ch) = self.channels.get_mut(id) {
            ch.replace_overlay(String::new());
        }
    }
    pub(super) fn draw_draft(&mut self, id: &str) {
        if self.pending.iter().any(|p| p.request.agent_id == id) {
            return;
        }
        if let (Some(run), Some(ch)) = (self.runs.get(id), self.channels.get_mut(id)) {
            let (before, after) = run.editor.draft();
            ch.replace_overlay(render(before, after));
        }
    }
}
