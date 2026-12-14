use super::*;
use lockbay_core::Line;
pub(super) const MAX_HISTORY: usize = 131_072;
pub struct Subscription {
    pub snapshot: String,
    pub output: broadcast::Receiver<String>,
    pub closed: watch::Receiver<bool>,
}

impl Channel {
    pub(super) fn new() -> Self {
        Self {
            history: Default::default(),
            review: None,
            tx: broadcast::channel(256).0,
            size: Size::default(),
            screen: Default::default(),
            overlay: String::new(),
            policy_visible: false,
        }
    }
    pub(super) fn append(&mut self, text: String) {
        if text.is_empty() {
            return;
        }
        self.dismiss_policy();
        self.history.append(&text);
        let painted = self.paint(&text);
        let _ = self.tx.send(painted);
    }
}
impl State {
    pub(super) fn channel(&mut self, id: &str) -> Result<&mut Channel> {
        if !self.channels.contains_key(id) && self.channels.len() >= 128 {
            let free = self
                .channels
                .iter()
                .find(|(k, c)| {
                    c.tx.receiver_count() == 0
                        && !self.runs.contains_key(*k)
                        && c.history.chunks.is_empty()
                })
                .map(|(k, _)| k.clone());
            if let Some(k) = free {
                self.channels.remove(&k);
            } else {
                return Err(E::Conflict("Terminal slot limit reached".into()));
            }
        }
        Ok(self.channels.entry(id.into()).or_insert_with(Channel::new))
    }
    pub(super) fn output(&mut self, id: &str, text: String) {
        if let Some(stream) = self.runs.get_mut(id).and_then(|r| r.stream.as_mut()) {
            stream.record(&text);
        }
        if let Some(ch) = self.channels.get_mut(id) {
            if self.runs.get(id).is_some_and(|run| run.task.is_none())
                && let Some(history) = ch.review.as_mut()
            {
                history.append(&text);
            }
            ch.append(text)
        }
    }
    pub(super) fn write(&mut self, id: &str, text: String) -> Result<()> {
        if let Some(w) = self.runs.get(id).and_then(|r| r.writer.as_ref()) {
            w.try_send(text)
                .map_err(|_| E::Conflict("Terminal input backpressure".into()))?;
        }
        Ok(())
    }
    pub(super) fn lines(&mut self, id: &str, mut commands: VecDeque<Line>) -> Result<()> {
        while let Some(line) = commands.pop_front() {
            match line {
                Line::Cancel => {
                    self.write(id, "\x03".into())?;
                }
                Line::Reject => {
                    if let Some(run) = self.runs.get_mut(id) {
                        run.editor = TerminalLine::default();
                    }
                    self.shell_policy(
                        id,
                        "\r\n[Policy BLOCKED] Unverified terminal editing sequence\r\n".into(),
                    );
                    return Ok(());
                }
                Line::Text(line) => {
                    let Some(r) = self.runs.get(id) else {
                        return Ok(());
                    };
                    let cwd = r.cwd.clone();
                    let decision = match risk::evaluate(&line, &cwd, &cwd) {
                        risk::Risk::Safe if r.context_changed && !line.trim().is_empty() => {
                            risk::Risk::Ask(
                                "shell_context",
                                "Current shell working directory is not verified".into(),
                            )
                        }
                        other => other,
                    };
                    match decision {
                        risk::Risk::Safe => self.write(id, format!("{line}\r"))?,
                        risk::Risk::Blocked => {
                            if let Some(run) = self.runs.get_mut(id) {
                                run.editor = TerminalLine::default();
                            }
                            self.shell_policy(
                                id,
                                format!("\r\n[Policy BLOCKED] {}\r\n", risk::BLOCKED),
                            );
                            return Ok(());
                        }
                        risk::Risk::Ask(action, reason) => {
                            self.ask(
                                id,
                                approval::Question {
                                    action,
                                    reason,
                                    command: line.clone(),
                                    cwd,
                                },
                                Answer::Input {
                                    line,
                                    rest: commands,
                                },
                            )?;
                            return Ok(());
                        }
                    }
                }
            }
        }
        Ok(())
    }
}
impl Terminals {
    pub fn closed_signal(&self) -> watch::Receiver<bool> {
        self.0.closed.subscribe()
    }
    pub fn subscribe(&self, id: &SafeId) -> Result<Subscription> {
        let mut s = self.state();
        if self.is_closed() {
            return Err(E::Conflict("Workspace is closing".into()));
        }
        let c = s.channel(&id.to_string())?;
        Ok(Subscription {
            snapshot: c
                .history
                .chunks
                .iter()
                .map(String::as_str)
                .chain(std::iter::once(c.visible_overlay()))
                .collect(),
            output: c.tx.subscribe(),
            closed: self.0.closed.subscribe(),
        })
    }
    pub fn interact(&self, id: &SafeId, action: TerminalAction<'_>) -> Result<()> {
        let id = id.to_string();
        let mut s = self.state();
        if self.is_closed() {
            return Ok(());
        }
        match action {
            TerminalAction::Resize { cols, rows }
                if (1..=1000).contains(&cols) && (1..=1000).contains(&rows) =>
            {
                s.channel(&id)?.size = Size { cols, rows };
                s.draw_draft(&id);
            }
            TerminalAction::Input(data) if data.chars().count() <= 65536 => {
                if s.pending.iter().any(|p| p.request.agent_id == id) {
                    if data.contains('\x03') {
                        s.cancel(&id);
                    }
                    return Ok(());
                }
                if s.meter_blocked(&id) && data != "\x03" {
                    return Err(super::meter::paused());
                }
                let Some(r) = s.runs.get_mut(&id) else {
                    return Ok(());
                };
                if r.writer.is_none() || r.stop.load(std::sync::atomic::Ordering::Acquire) {
                    return Ok(());
                }
                if r.guard {
                    let lines = r.editor.feed(data);
                    if let Some(ch) = s.channels.get_mut(&id) {
                        ch.dismiss_policy();
                    }
                    if !lines.is_empty() {
                        s.clear_draft(&id);
                        s.lines(&id, lines.into())?;
                    }
                    s.draw_draft(&id);
                } else {
                    s.write(&id, data.into())?
                }
            }
            _ => (),
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn replay_retains_the_exact_character_tail_across_reads() -> Result<()> {
        let hub = Terminals::default();
        let id: SafeId = "agent-1".parse().map_err(std::io::Error::other)?;
        let mut subscriber = hub.subscribe(&id)?;
        let text = "\u{6ce2}".repeat(MAX_HISTORY + 7);
        hub.state().output("agent-1", text.clone());
        assert_eq!(subscriber.output.try_recv().ok(), Some(text));
        hub.state().output("agent-1", "tail".into());
        assert_eq!(
            hub.subscribe(&id)?.snapshot,
            format!("{}tail", "\u{6ce2}".repeat(MAX_HISTORY - 4))
        );
        assert!(
            subscriber
                .closed
                .has_changed()
                .is_ok_and(|changed| !changed)
        );
        hub.close();
        assert!(*subscriber.closed.borrow());
        Ok(())
    }
}
