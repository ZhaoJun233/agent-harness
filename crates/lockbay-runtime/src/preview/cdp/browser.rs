use super::profile::Profile;
use crate::pty::{Launch, Process, Size, Spawned};
use std::{
    ffi::{OsStr, OsString},
    io::{self, Read},
    net::Ipv4Addr,
    path::PathBuf,
    thread,
};
fn should_strip_control_env(key: &OsStr) -> bool {
    // 同时剥离 HARNESS_* 与 LOCKBAY_* 控制面环境变量，避免泄露给无头浏览器子进程。
    let upper = key.to_string_lossy().to_ascii_uppercase();
    upper.starts_with("HARNESS_") || upper.starts_with("LOCKBAY_")
}

pub(super) struct Browser {
    process: Option<Process>,
    reader: Option<thread::JoinHandle<()>>,
    profile: Profile,
}
impl Browser {
    pub(super) fn start(exe: PathBuf, allow: &super::Target) -> io::Result<Self> {
        let profile = Profile::create()?;
        let guard = tokio::net::TcpSocket::new_v4()?;
        guard.bind((Ipv4Addr::LOCALHOST, 0).into())?;
        // Unapproved origins go to a private, non-forwarding loopback socket. Fetch interception
        // independently validates each page/worker request, including redirects and denied ports.
        let port = guard.local_addr()?.port();
        let mut args: Vec<OsString> = [
            "--headless=new",
            "--disable-gpu",
            "--no-first-run",
            "--no-default-browser-check",
            "--disable-extensions",
            "--disable-background-networking",
            "--disable-sync",
            "--disable-quic",
            "--disable-dev-shm-usage",
            "--disable-component-update",
            "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
            "--metrics-recording-only",
            "--remote-debugging-address=127.0.0.1",
            "--remote-debugging-port=0",
        ]
        .map(Into::into)
        .to_vec();
        args.push(format!("--proxy-server=http://127.0.0.1:{port}").into());
        args.push(format!("--proxy-bypass-list=<-loopback>;http://{}", allow.authority).into());
        let mut profile_arg = OsString::from("--user-data-dir=");
        profile_arg.push(profile.path());
        args.extend([profile_arg, OsString::from("about:blank")]);
        let launch = Launch {
            exe,
            args,
            cwd: profile.path().into(),
            env: std::env::vars_os()
                .filter(|(k, _)| !should_strip_control_env(k))
                .collect(),
            #[cfg(windows)]
            shell_line: None,
        };
        let Spawned {
            process,
            mut output,
            input,
        } = Process::start(&launch, Size::default())?;
        let reader = thread::Builder::new()
            .name("cdp-output".into())
            .spawn(move || {
                let _guard = guard;
                let _input = input;
                let _ = io::copy(&mut output, &mut io::sink());
            })?;
        Ok(Self {
            process: Some(process),
            reader: Some(reader),
            profile,
        })
    }
    pub(super) fn port(&mut self) -> io::Result<Option<u16>> {
        if self
            .process
            .as_mut()
            .ok_or_else(|| io::Error::other("browser closed"))?
            .exited()?
            .is_some()
        {
            return Err(io::Error::other("Browser exited before capture"));
        }
        let file =
            match std::fs::File::open(self.profile.path().join(OsStr::new("DevToolsActivePort"))) {
                Ok(f) => f,
                Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
                Err(e) => return Err(e),
            };
        let mut s = String::new();
        file.take(1024).read_to_string(&mut s)?;
        let mut lines = s.lines();
        let port = lines
            .next()
            .and_then(|p| p.parse::<u16>().ok())
            .filter(|p| *p != 0);
        Ok(port.filter(|_| {
            lines
                .next()
                .is_some_and(|s| s.starts_with("/devtools/browser/"))
        }))
    }
}
impl Drop for Browser {
    fn drop(&mut self) {
        if let Some(p) = self.process.take() {
            let _ = p.finish();
        }
        if let Some(h) = self.reader.take() {
            let _ = h.join();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::should_strip_control_env;
    use std::ffi::OsStr;

    #[test]
    fn strips_both_lockbay_and_harness_env_prefixes() {
        assert!(should_strip_control_env(OsStr::new("LOCKBAY_TOKEN")));
        assert!(should_strip_control_env(OsStr::new("lockbay_api_url")));
        assert!(should_strip_control_env(OsStr::new("HARNESS_API_URL")));
        assert!(should_strip_control_env(OsStr::new("harness_workspace_id")));
        assert!(!should_strip_control_env(OsStr::new("PATH")));
    }
}
