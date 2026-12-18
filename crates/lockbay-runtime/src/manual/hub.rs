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
            // 仅回收无人订阅且已结束的 proc-* 进程通道；运行中内核 Root 与手动槽位绝不动。
            let free = self
                .channels
                .iter()
                .filter(|(k, c)| {
                    k.starts_with("proc-")
                        && c.tx.receiver_count() == 0
                        && !self.runs.contains_key(k.as_str())
                        && !super::process_channel::is_running(k)
                })
                .min_by_key(|(k, c)| (!c.history.chunks.is_empty(), k.as_str()))
                .map(|(k, _)| k.clone());
            if let Some(k) = free {
                self.channels.remove(&k);
                super::process_channel::clear_state(&k);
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

    fn sid(raw: &str) -> std::io::Result<SafeId> {
        raw.parse().map_err(std::io::Error::other)
    }

    #[test]
    fn reclaims_ended_proc_channels_beyond_128_without_touching_manual_slots() -> Result<()> {
        let hub = Terminals::default();
        let manual = sid("agent-1")?;
        hub.push_process_output(&manual, "manual-slot-output".into());
        for i in 0..200 {
            let id = sid(&format!("proc-reclaim{i:04}"))?;
            hub.open_process_channel(&id)?;
            hub.push_process_output(&id, format!("line-{i}\n"));
            hub.mark_process_channel_ended(&id);
        }
        let (content, _) = hub.read_process_log(&manual).unwrap_or_default();
        assert_eq!(content, "manual-slot-output");
        let last = sid("proc-reclaim0199")?;
        assert!(hub.read_process_log(&last).is_some());
        Ok(())
    }

    #[test]
    fn does_not_evict_subscribed_proc_channels() -> Result<()> {
        let hub = Terminals::default();
        let mut subs = Vec::new();
        for i in 0..128 {
            let id = sid(&format!("proc-subs{i:04}"))?;
            hub.open_process_channel(&id)?;
            hub.mark_process_channel_ended(&id);
            subs.push(hub.subscribe(&id)?);
        }
        let extra = sid("proc-extra001")?;
        assert!(matches!(hub.subscribe(&extra), Err(E::Conflict(_))));
        drop(subs.remove(0));
        assert!(hub.subscribe(&extra).is_ok());
        hub.mark_process_channel_ended(&extra);
        Ok(())
    }

    #[test]
    fn never_reclaims_running_kernel_root_proc_channel() -> Result<()> {
        let hub = Terminals::default();
        let manual = sid("agent-1")?;
        hub.push_process_output(&manual, "manual-slot-output".into());
        let running = sid("proc-0000running")?;
        hub.open_process_channel(&running)?;
        hub.push_process_output(&running, "root-output\n".into());
        for i in 0..126 {
            let id = sid(&format!("proc-ended{i:04}"))?;
            hub.open_process_channel(&id)?;
            hub.push_process_output(&id, format!("ended-{i}\n"));
            hub.mark_process_channel_ended(&id);
        }
        let extra = sid("proc-zzzzextra")?;
        hub.open_process_channel(&extra)?;
        let (content, _) = hub.read_process_log(&running).unwrap_or_default();
        assert!(
            content.contains("root-output"),
            "running root channel reclaimed: {content}"
        );
        assert!(hub.read_process_log(&extra).is_some());
        hub.mark_process_channel_ended(&running);
        hub.mark_process_channel_ended(&extra);
        Ok(())
    }
}
