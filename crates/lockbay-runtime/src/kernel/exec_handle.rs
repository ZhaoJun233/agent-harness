use super::{child_proc::ExecClock, root_guard::RootConfig};
use crate::{
    artifacts::{ArtifactError as E, Result},
    git_exec::tree,
};
use lockbay_core::ProcessId;
use std::{
    io::Write,
    process::{Child, ChildStdin},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
};

/// Logical root execution handle; stdin is the single input channel for prompts and handoffs.
pub(super) struct LiveRoot {
    pub process_id: ProcessId,
    pub generation: u32,
    pub turns: u32,
    pub config: RootConfig,
    pub cancel: Arc<AtomicBool>,
    pub clock: ExecClock,
    pub stdin: Option<ChildStdin>,
    pub child: Child,
    pub guard: tree::Guard,
}

impl LiveRoot {
    pub(super) fn send_line(&mut self, text: &str) -> Result<()> {
        if text.as_bytes().contains(&0) {
            return Err(E::Invalid("stdin input contains NUL".into()));
        }
        let Some(stdin) = self.stdin.as_mut() else {
            return Err(E::Conflict("Root process stdin closed".into()));
        };
        stdin.write_all(text.as_bytes())?;
        stdin.write_all(b"\n")?;
        stdin.flush()?;
        Ok(())
    }

    pub(super) fn kill_tree(&mut self) {
        self.cancel.store(true, Ordering::Release);
        self.clock.pause();
        self.stdin.take();
        tree::kill(&mut self.child, &mut self.guard);
    }
}

impl Drop for LiveRoot {
    fn drop(&mut self) {
        self.kill_tree();
    }
}
