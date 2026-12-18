use crate::artifacts::{ArtifactError as E, Result};
use std::sync::{Arc, Condvar, Mutex};

pub(crate) const MAX_LINE_BYTES: usize = 4 * 1024 * 1024;

pub(crate) fn validate_input(text: &str) -> Result<()> {
    if text.as_bytes().contains(&0) {
        return Err(E::Invalid("stdin input contains NUL".into()));
    }
    if text.len().saturating_add(1) > MAX_LINE_BYTES {
        return Err(E::Invalid(format!(
            "stdin input exceeds {MAX_LINE_BYTES} bytes"
        )));
    }
    Ok(())
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum GateState {
    Pending,
    Ready,
    Aborted,
}

/// 启动栅栏：排水线程先运行，限时输入写入与根注册完成前，监控终态动作必须等待确认。
#[derive(Clone)]
pub(crate) struct StartupGate(Arc<(Mutex<GateState>, Condvar)>);

impl StartupGate {
    pub(crate) fn new() -> Self {
        Self(Arc::new((Mutex::new(GateState::Pending), Condvar::new())))
    }

    pub(crate) fn commit(&self) {
        let (lock, cv) = &*self.0;
        let mut state = lock.lock().unwrap_or_else(|e| e.into_inner());
        if *state == GateState::Pending {
            *state = GateState::Ready;
        }
        cv.notify_all();
    }

    pub(crate) fn abort(&self) {
        let (lock, cv) = &*self.0;
        let mut state = lock.lock().unwrap_or_else(|e| e.into_inner());
        if *state == GateState::Pending {
            *state = GateState::Aborted;
        }
        cv.notify_all();
    }

    pub(crate) fn wait(&self) -> bool {
        let (lock, cv) = &*self.0;
        let mut state = lock.lock().unwrap_or_else(|e| e.into_inner());
        while *state == GateState::Pending {
            state = cv.wait(state).unwrap_or_else(|e| e.into_inner());
        }
        *state == GateState::Ready
    }
}
