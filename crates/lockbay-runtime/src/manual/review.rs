use super::{hub::MAX_HISTORY, *};

#[derive(Default)]
pub(super) struct History {
    pub(super) chunks: VecDeque<String>,
    count: usize,
    truncated: bool,
}

impl History {
    pub(super) fn is_truncated(&self) -> bool {
        self.truncated
    }

    pub(super) fn append(&mut self, text: &str) {
        if text.is_empty() {
            return;
        }
        self.count += text.chars().count();
        self.chunks.push_back(text.into());
        while self.count > MAX_HISTORY {
            self.truncated = true;
            let excess = self.count - MAX_HISTORY;
            let Some(first) = self.chunks.front_mut() else {
                break;
            };
            if let Some((offset, _)) = first.char_indices().nth(excess) {
                first.drain(..offset);
                self.count -= excess;
            } else {
                self.count -= first.chars().count();
                self.chunks.pop_front();
            }
        }
    }
}

impl Terminals {
    pub fn manual_review(&self, id: &SafeId) -> Option<(String, bool)> {
        let (raw, truncated) = {
            let state = self.state();
            if self.is_closed() {
                return None;
            }
            let history = state.channels.get(&id.to_string())?.review.as_ref()?;
            (
                history.chunks.iter().cloned().collect::<String>(),
                history.truncated,
            )
        };
        let plain = lockbay_core::strip_ansi(&raw.replace("\r\n", "\n").replace('\r', "\n"));
        Some((plain, truncated))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn late_exit_cannot_retire_another_run_or_process() {
        let hub = Terminals::default();
        let mut state = hub.state();
        let (send, receive) = std::sync::mpsc::channel();
        let run = Run::new(
            Arc::new(move |event| {
                let _ = send.send(event);
            }),
            Default::default(),
            false,
            false,
        );
        let token = run.token;
        state.runs.insert("agent-1".into(), run);
        let mut slot = lifecycle::slot("agent-1", Preset::Shell, "VERIFYING");
        slot.pid = Some(55);
        let ignore: Notify = Arc::new(|_| {});
        state.slot(slot, &ignore);
        state.retired_pid("agent-1", Uuid::new_v4(), 55);
        state.retired_pid("agent-1", token, 54);
        assert!(receive.try_recv().is_err());
        state.retired_pid("agent-1", token, 55);
        assert!(matches!(receive.try_recv(), Ok(Notice::Slot(slot)) if slot.pid.is_none()));
        state.retired_pid("agent-1", token, 55);
        assert!(receive.try_recv().is_err());
    }

    #[test]
    fn manual_tail_is_bounded_by_unicode_scalars_and_mount() -> Result<()> {
        let hub = Terminals::default();
        let id: SafeId = "agent-1".parse().map_err(std::io::Error::other)?;
        let mut history = History::default();
        history.append(&"波".repeat(MAX_HISTORY));
        assert!(!history.truncated);
        history.append("尾");
        hub.state().channel("agent-1")?.review = Some(history);
        assert_eq!(
            hub.manual_review(&id),
            Some((format!("{}尾", "波".repeat(MAX_HISTORY - 1)), true))
        );
        assert_eq!(Terminals::default().manual_review(&id), None);
        hub.close();
        assert_eq!(hub.manual_review(&id), None);
        Ok(())
    }
}
