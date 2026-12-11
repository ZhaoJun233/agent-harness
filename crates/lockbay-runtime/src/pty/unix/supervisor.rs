#[cfg(not(target_os = "linux"))]
use nix::sys::signal::killpg;
#[cfg(target_os = "linux")]
use nix::sys::{
    signal::kill,
    wait::{WaitPidFlag, WaitStatus, waitpid},
};
use nix::{
    fcntl::{FcntlArg, OFlag, fcntl},
    sys::signal::Signal,
    unistd::{Pid, setsid},
};
#[cfg(target_os = "linux")]
use std::fs;
use std::{
    env,
    fs::OpenOptions,
    io::{self, Read, Write},
    os::unix::{fs::OpenOptionsExt, process::CommandExt},
    process::{Command, Stdio},
    thread,
    time::Duration,
};

// This single-purpose child owns exactly one session. The control pipe closes even if
// lockbayd is killed. Linux reparents its orphan descendants here, not into the daemon.
pub(crate) fn host() -> io::Result<i32> {
    let mut args = env::args_os().skip(2);
    let tty = args
        .next()
        .ok_or_else(|| io::Error::other("missing terminal"))?;
    let exe = args
        .next()
        .ok_or_else(|| io::Error::other("missing executable"))?;
    #[cfg(target_os = "linux")]
    {
        nix::sys::prctl::set_child_subreaper(true)?;
        fs::metadata("/proc/thread-self/children")?;
    }
    let term = OpenOptions::new()
        .read(true)
        .write(true)
        .custom_flags(libc::O_NOCTTY)
        .open(tty)?;
    if !std::io::IsTerminal::is_terminal(&term) {
        return Err(io::Error::other("not a terminal"));
    }
    fcntl(&io::stdin(), FcntlArg::F_SETFL(OFlag::O_NONBLOCK))?;
    let mut cmd = Command::new(exe);
    cmd.args(args)
        .stdin(Stdio::from(term.try_clone()?))
        .stdout(Stdio::from(term.try_clone()?))
        .stderr(Stdio::from(term));
    // Only async-signal-safe syscalls are used between fork and exec.
    unsafe {
        cmd.pre_exec(|| {
            setsid()?;
            if libc::ioctl(0, libc::TIOCSCTTY, 0) < 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        });
    }
    let mut child = cmd.spawn()?;
    let pid = Pid::from_raw(child.id() as i32);
    let result = (|| -> io::Result<i32> {
        writeln!(io::stdout().lock(), "{}", pid.as_raw())?;
        loop {
            if let Some(code) = child.try_wait()? {
                return Ok(code.code().unwrap_or(1));
            }
            match io::stdin().read(&mut [0u8; 1]) {
                Err(e) if e.kind() == io::ErrorKind::WouldBlock => (),
                _ => return Ok(1),
            }
            thread::sleep(Duration::from_millis(15));
        }
    })();
    #[cfg(target_os = "linux")]
    reap_tree()?;
    #[cfg(not(target_os = "linux"))]
    {
        let _ = killpg(pid, Signal::SIGKILL);
        let _ = child.wait();
    }
    result
}

#[cfg(target_os = "linux")]
fn reap_tree() -> io::Result<()> {
    loop {
        // A direct child can't reuse its PID until this owner has reaped it. Re-scan
        // after each adoption, including grandchildren that started their own session.
        for s in fs::read_to_string("/proc/thread-self/children")?.split_whitespace() {
            let id = s.parse::<i32>().map_err(io::Error::other)?;
            if id > 0 {
                let _ = kill(Pid::from_raw(id), Signal::SIGKILL);
            }
        }
        match waitpid(None, Some(WaitPidFlag::WNOHANG)) {
            Err(nix::errno::Errno::ECHILD) => return Ok(()),
            Ok(WaitStatus::StillAlive) => thread::sleep(Duration::from_millis(5)),
            Ok(_) | Err(nix::errno::Errno::EINTR) => (),
            Err(e) => return Err(e.into()),
        }
    }
}
