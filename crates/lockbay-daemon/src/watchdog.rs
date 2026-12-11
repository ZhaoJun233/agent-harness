use std::{io, time::Duration};

#[cfg(windows)]
type Handle = std::os::windows::io::OwnedHandle;
#[cfg(unix)]
type Handle = nix::unistd::Pid;

pub(super) struct Parent(Option<Handle>);

impl Parent {
    pub(super) fn open(pid: Option<u32>) -> io::Result<Self> {
        Ok(Self(pid.map(pin).transpose()?))
    }

    pub(super) async fn shutdown(self) {
        let gone = async {
            let Some(handle) = self.0 else {
                return std::future::pending::<()>().await;
            };
            while alive(&handle) {
                tokio::time::sleep(Duration::from_millis(250)).await;
            }
        };
        tokio::select! {
            _ = terminate() => (),
            _ = gone => (),
        }
    }
}

#[cfg(windows)]
async fn terminate() {
    let _ = tokio::signal::ctrl_c().await;
}

#[cfg(unix)]
async fn terminate() {
    use tokio::signal::unix::{SignalKind, signal};
    // Unix 平台同时监听 SIGINT 与 SIGTERM，确保收到终止信号时执行优雅回收。
    match signal(SignalKind::terminate()) {
        Ok(mut sigterm) => {
            tokio::select! {
                _ = tokio::signal::ctrl_c() => (),
                _ = sigterm.recv() => (),
            }
        }
        Err(_) => {
            let _ = tokio::signal::ctrl_c().await;
        }
    }
}

#[cfg(windows)]
fn pin(pid: u32) -> io::Result<Handle> {
    use std::os::windows::io::FromRawHandle;
    use windows_sys::Win32::System::Threading::{OpenProcess, PROCESS_SYNCHRONIZE};
    // Only wait permission is needed. The retained handle cannot follow PID reuse.
    let raw = unsafe { OpenProcess(PROCESS_SYNCHRONIZE, 0, pid) };
    if raw.is_null() {
        return Err(io::Error::last_os_error());
    }
    Ok(unsafe { Handle::from_raw_handle(raw) })
}

#[cfg(windows)]
fn alive(handle: &Handle) -> bool {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::{Foundation::WAIT_TIMEOUT, System::Threading::WaitForSingleObject};
    // OwnedHandle remains live for the entire nonblocking wait.
    unsafe { WaitForSingleObject(handle.as_raw_handle(), 0) == WAIT_TIMEOUT }
}

#[cfg(unix)]
fn pin(pid: u32) -> io::Result<Handle> {
    let raw = i32::try_from(pid).map_err(io::Error::other)?;
    let pid = Handle::from_raw(raw);
    if alive(&pid) {
        Ok(pid)
    } else {
        Err(io::Error::new(
            io::ErrorKind::NotFound,
            "parent process not alive",
        ))
    }
}

#[cfg(unix)]
fn alive(pid: &Handle) -> bool {
    matches!(
        nix::sys::signal::kill(*pid, None),
        Ok(()) | Err(nix::errno::Errno::EPERM)
    )
}

#[cfg(test)]
mod tests {
    #[cfg(unix)]
    #[tokio::test]
    async fn sigterm_triggers_shutdown() -> Result<(), Box<dyn std::error::Error>> {
        use super::*;

        // 注册 SIGTERM 监听并向自身发信号，验证优雅关闭 future 及时返回。
        let watch = Parent::open(None)?;
        let task = tokio::spawn(watch.shutdown());
        tokio::time::sleep(Duration::from_millis(50)).await;
        nix::sys::signal::kill(nix::unistd::Pid::this(), nix::sys::signal::Signal::SIGTERM)?;
        tokio::time::timeout(Duration::from_secs(2), task).await??;
        Ok(())
    }
}
