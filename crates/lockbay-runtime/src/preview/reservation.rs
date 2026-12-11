use super::PreviewPool;
use std::io;
use std::sync::{Mutex, MutexGuard};

#[derive(Default)]
pub(super) struct CapturePorts(Mutex<Option<(u16, Option<u16>)>>);
impl CapturePorts {
    fn get(&self) -> MutexGuard<'_, Option<(u16, Option<u16>)>> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }
    pub(super) fn debugger(&self) -> Option<u16> {
        self.get().as_ref().and_then(|(_, port)| *port)
    }
    pub(super) fn contains(&self, port: u16) -> bool {
        self.get()
            .is_some_and(|(target, debug)| target == port || debug == Some(port))
    }
}
pub(super) struct Reservation<'a>(&'a CapturePorts);
impl Drop for Reservation<'_> {
    fn drop(&mut self) {
        self.0.get().take();
    }
}
impl PreviewPool {
    pub(super) fn reserve_target(&self, target: u16) -> io::Result<Reservation<'_>> {
        let sessions = self.sessions();
        if self.api == target || sessions.iter().any(|s| s.port == target) {
            return Err(io::Error::other("Reserved capture port"));
        }
        *self.capture_ports.get() = Some((target, None));
        Ok(Reservation(&self.capture_ports))
    }
    pub(super) fn reserve_debugger(&self, debugger: u16) -> io::Result<()> {
        let sessions = self.sessions();
        let mut capture = self.capture_ports.get();
        let Some((target, debug)) = capture.as_mut() else {
            return Err(io::Error::other("No active capture"));
        };
        if self.api == debugger
            || *target == debugger
            || sessions
                .iter()
                .any(|s| s.port == debugger || s.proxy.target.address.port() == debugger)
        {
            return Err(io::Error::other("Reserved debugger port"));
        }
        *debug = Some(debugger);
        Ok(())
    }
}
