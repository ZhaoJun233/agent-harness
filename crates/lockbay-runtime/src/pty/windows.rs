mod argv;
mod spawn;
use super::{Launch, Size, Spawned};
use std::{
    fs::File,
    io,
    os::windows::io::{AsRawHandle, OwnedHandle},
};
use windows_sys::Win32::{
    Foundation::{WAIT_FAILED, WAIT_OBJECT_0, WAIT_TIMEOUT},
    System::{
        Console::*,
        JobObjects::{
            JOBOBJECT_BASIC_ACCOUNTING_INFORMATION, JobObjectBasicAccountingInformation,
            QueryInformationJobObject, TerminateJobObject,
        },
        Threading::{GetExitCodeProcess, WaitForSingleObject},
    },
};

struct Console(HPCON);
impl Drop for Console {
    fn drop(&mut self) {
        unsafe { ClosePseudoConsole(self.0) }
    }
}

pub(crate) struct Process {
    process: OwnedHandle,
    job: OwnedHandle,
    console: Console,
    pub pid: u32,
}

fn coord(s: Size) -> COORD {
    COORD {
        X: s.cols as i16,
        Y: s.rows as i16,
    }
}
fn hr(result: i32) -> io::Result<()> {
    if result < 0 {
        Err(io::Error::from_raw_os_error(result & 0xffff))
    } else {
        Ok(())
    }
}
impl Process {
    pub(crate) fn start(launch: &Launch, size: Size) -> io::Result<Spawned> {
        let (child_in, input) = io::pipe()?;
        let (output, child_out) = io::pipe()?;
        let mut raw = 0;
        // ConPTY duplicates the two console-side pipe ends before returning.
        hr(unsafe {
            CreatePseudoConsole(
                coord(size),
                child_in.as_raw_handle(),
                child_out.as_raw_handle(),
                0,
                &mut raw,
            )
        })?;
        let console = Console(raw);
        drop((child_in, child_out));
        let (process, job, pid) = spawn::launch(launch, console.0)?;
        Ok(Spawned {
            process: Self {
                process,
                job,
                console,
                pid,
            },
            output: File::from(OwnedHandle::from(output)),
            input: File::from(OwnedHandle::from(input)),
        })
    }
    pub(crate) fn resize(&self, size: Size) -> io::Result<()> {
        hr(unsafe { ResizePseudoConsole(self.console.0, coord(size)) })
    }
    pub(crate) fn exited(&mut self) -> io::Result<Option<i32>> {
        match unsafe { WaitForSingleObject(self.process.as_raw_handle(), 0) } {
            WAIT_TIMEOUT => Ok(None),
            WAIT_FAILED => Err(io::Error::last_os_error()),
            _ => {
                let mut code = 0;
                if unsafe { GetExitCodeProcess(self.process.as_raw_handle(), &mut code) } == 0 {
                    return Err(io::Error::last_os_error());
                }
                Ok(Some(code as i32))
            }
        }
    }
    pub(crate) fn finish(self) -> io::Result<()> {
        let result = unsafe { TerminateJobObject(self.job.as_raw_handle(), 1) };
        if result == 0 {
            return Err(io::Error::last_os_error());
        }
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        // Job accounting may reach zero before the leader's sockets and file handles are released.
        match unsafe { WaitForSingleObject(self.process.as_raw_handle(), 5000) } {
            WAIT_OBJECT_0 => (),
            WAIT_FAILED => return Err(io::Error::last_os_error()),
            _ => return Err(io::Error::other("Process exit did not complete")),
        }
        loop {
            let mut info = JOBOBJECT_BASIC_ACCOUNTING_INFORMATION::default();
            if unsafe {
                QueryInformationJobObject(
                    self.job.as_raw_handle(),
                    JobObjectBasicAccountingInformation,
                    (&raw mut info).cast(),
                    std::mem::size_of_val(&info) as u32,
                    std::ptr::null_mut(),
                )
            } == 0
            {
                return Err(io::Error::last_os_error());
            }
            if info.ActiveProcesses == 0 {
                break;
            }
            if std::time::Instant::now() >= deadline {
                return Err(io::Error::other("PTY process tree did not exit"));
            }
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        // Last job handle closes before the console; the output reader stays live during ClosePseudoConsole.
        Ok(())
    }
}
