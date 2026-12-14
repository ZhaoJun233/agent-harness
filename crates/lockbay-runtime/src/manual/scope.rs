use super::*;
use crate::tasks::execution::Queue;
use lockbay_store::{Attempt, Step};
use std::{
    fs::File,
    io::{self, Write},
};

#[derive(Clone)]
pub(super) struct TaskOwner {
    pub queue: Arc<Queue>,
    pub attempt: Attempt,
}
impl TaskOwner {
    pub(super) fn update(&self, step: Step<'_>, notify: &Notify) -> Result<()> {
        notify(Notice::Task(Box::new(
            self.queue.advance(&self.attempt, step)?,
        )));
        Ok(())
    }
}
impl Run {
    pub(super) fn new(notify: Notify, cwd: PathBuf, worktree: bool, guard: bool) -> Self {
        Self {
            budget: None,
            token: Uuid::new_v4(),
            stop: Default::default(),
            done: Default::default(),
            notify,
            editor: Default::default(),
            writer: None,
            cwd,
            guard,
            context_changed: false,
            worktree,
            task: None,
            hook_open: false,
            allowed: Default::default(),
            stream: None,
        }
    }
}
pub(super) struct Transcript {
    file: File,
    tail: VecDeque<String>,
    size: usize,
    pub error: Option<io::Error>,
}
impl Transcript {
    pub(super) fn new(file: File) -> Self {
        Self {
            file,
            tail: VecDeque::new(),
            size: 0,
            error: None,
        }
    }
    pub(super) fn record(&mut self, text: &str) {
        if self.error.is_none() {
            self.error = self.file.write_all(text.as_bytes()).err();
        }
        self.size += text.len();
        self.tail.push_back(text.into());
        while self.size > 256000 && self.tail.len() > 1 {
            if let Some(s) = self.tail.pop_front() {
                self.size -= s.len();
            }
        }
    }
    pub(super) fn summary(&mut self) -> Result<String> {
        if let Some(e) = self.error.take() {
            return Err(e.into());
        }
        let text = lockbay_core::strip_ansi(&self.tail.drain(..).collect::<String>());
        self.size = 0;
        let text = text.trim();
        if text.chars().count() <= 1200 {
            return Ok(text.into());
        }
        let marker = "\n...(truncated)...\n";
        let head = text.chars().take(400).collect::<String>();
        let tail = text
            .chars()
            .rev()
            .take(1200 - marker.len() - 400)
            .collect::<Vec<_>>();
        Ok(format!(
            "{}{marker}{}",
            head.trim_end(),
            tail.into_iter().rev().collect::<String>().trim_start()
        ))
    }
}
