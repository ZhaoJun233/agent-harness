use super::{Channel, State};

// UI only. The shell receives reconstructed lines, never these display bytes.
const ALT: &str = "\x1b[?1049h\x1b[H";
const RETURN: &str = "\x1b[?1049l";
fn render(ch: &Channel, before: &[char], after: &[char]) -> String {
    if before.is_empty() && after.is_empty() {
        return String::new();
    }
    // Avoid scrolling the primary screen even at its bottom right. Longer
    // drafts get a cursor-centred window on the temporary screen.
    let cols = usize::from(ch.size.cols);
    let wide = before.iter().chain(after).any(|c| !c.is_ascii());
    let width = if wide { 2 } else { 1 };
    let limit = (cols / width).saturating_sub(1).max(1);
    let mut view = if wide || before.len() + after.len() > limit / 3 {
        String::from(ALT)
    } else {
        String::new()
    };
    let left = before.len().min(limit - after.len().min(limit / 2));
    let right = after.len().min(limit - left);
    let before = &before[before.len() - left..];
    view.push_str("\x1b[?7l\x1b7");
    view.extend(before);
    if right != 0 {
        view.extend(after.iter().rev().take(right));
        view.push_str("\x1b8");
        view.extend(before);
    }
    if ch.screen.wrap() {
        view.push_str("\x1b[?7h");
    }
    view
}
impl Channel {
    pub(super) fn dismiss_policy(&mut self) {
        if self.policy_visible {
            self.policy_visible = false;
            self.history.append(RETURN);
            let _ = self.tx.send(RETURN.into());
        }
    }
    pub(super) fn visible_overlay(&self) -> &str {
        if self.screen.available() {
            &self.overlay
        } else {
            ""
        }
    }
    fn erase(&self) -> &'static str {
        let view = self.visible_overlay();
        if view.is_empty() {
            ""
        } else if view.starts_with(ALT) {
            RETURN
        } else {
            "\x1b8\x1b[K"
        }
    }
    pub(super) fn paint(&mut self, text: &str) -> String {
        let clear = self.erase();
        self.screen.observe(text);
        format!("{clear}{text}{}", self.visible_overlay())
    }
    fn replace_overlay(&mut self, new: String) {
        if new != self.overlay {
            if self.screen.available() {
                let _ = self.tx.send(format!("{}{new}", self.erase()));
            }
            self.overlay = new;
        }
    }
}
impl State {
    pub(super) fn shell_policy(&mut self, id: &str, text: String) {
        if let Some(ch) = self.channels.get_mut(id) {
            ch.review.get_or_insert_default().append(&text);
            if !ch.screen.available() {
                return;
            }
            ch.dismiss_policy();
            let full = text.trim();
            let status = full
                .strip_prefix("[Policy ")
                .and_then(|s| s.split_once(']'))
                .map_or("!", |p| p.0);
            let cols = usize::from(ch.size.cols);
            let message = if cols < 16 { status } else { full };
            let body: String = message
                .chars()
                .filter(|c| !c.is_control())
                .take(cols * usize::from(ch.size.rows))
                .collect();
            let view = format!("{ALT}{body}");
            ch.history.append(&view);
            let _ = ch.tx.send(view);
            ch.policy_visible = true;
        }
    }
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
            if !before.is_empty() || !after.is_empty() {
                ch.dismiss_policy();
            }
            ch.replace_overlay(render(ch, before, after));
        }
    }
}
