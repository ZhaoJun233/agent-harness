use super::{Launch, argv};
use std::{
    ffi::c_void,
    io,
    mem::{size_of, size_of_val},
    os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
    ptr::{null, null_mut},
};
use windows_sys::Win32::{
    Foundation::HANDLE,
    System::{Console::HPCON, JobObjects::*, Threading::*},
};

fn job() -> io::Result<OwnedHandle> {
    let raw = unsafe { CreateJobObjectW(null(), null()) };
    if raw.is_null() {
        return Err(io::Error::last_os_error());
    }
    let job = unsafe { OwnedHandle::from_raw_handle(raw) };
    let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    if unsafe {
        SetInformationJobObject(
            raw,
            JobObjectExtendedLimitInformation,
            &limits as *const _ as *const c_void,
            size_of_val(&limits) as u32,
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    };
    Ok(job)
}

struct Attrs(Vec<usize>);
impl Attrs {
    fn new() -> io::Result<Self> {
        let mut bytes = 0;
        unsafe { InitializeProcThreadAttributeList(null_mut(), 2, 0, &mut bytes) };
        if bytes == 0 {
            return Err(io::Error::last_os_error());
        }
        let mut buf = vec![0usize; bytes.div_ceil(size_of::<usize>())];
        if unsafe { InitializeProcThreadAttributeList(buf.as_mut_ptr().cast(), 2, 0, &mut bytes) }
            == 0
        {
            return Err(io::Error::last_os_error());
        };
        Ok(Self(buf))
    }
    fn set(&mut self, key: u32, value: *const c_void, len: usize) -> io::Result<()> {
        if unsafe {
            UpdateProcThreadAttribute(
                self.0.as_mut_ptr().cast(),
                0,
                key as usize,
                value,
                len,
                null_mut(),
                null(),
            )
        } == 0
        {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }
}
impl Drop for Attrs {
    fn drop(&mut self) {
        unsafe { DeleteProcThreadAttributeList(self.0.as_mut_ptr().cast()) }
    }
}

pub(super) fn launch(l: &Launch, console: HPCON) -> io::Result<(OwnedHandle, OwnedHandle, u32)> {
    let job = job()?;
    let jobs = [job.as_raw_handle()];
    let mut attrs = Attrs::new()?;
    // The kernel assigns the job at birth; no runnable interval exists outside containment.
    attrs.set(
        PROC_THREAD_ATTRIBUTE_JOB_LIST,
        jobs.as_ptr().cast(),
        size_of::<HANDLE>(),
    )?;
    attrs.set(
        PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE,
        console as *const c_void,
        size_of::<HPCON>(),
    )?;
    let mut si = STARTUPINFOEXW::default();
    si.StartupInfo.cb = size_of::<STARTUPINFOEXW>() as u32;
    // Null standard handles are filled by the new console, not copied from the
    // daemon (which commonly has a redirected stderr readiness pipe).
    si.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    si.lpAttributeList = attrs.0.as_mut_ptr().cast();
    let mut pi = PROCESS_INFORMATION::default();
    let app = argv::wide(l.exe.as_os_str())?;
    let cwd = argv::wide(l.cwd.as_os_str())?;
    let mut cmd = argv::command(l)?;
    let env = argv::environment(l)?;
    let ok = unsafe {
        CreateProcessW(
            app.as_ptr(),
            cmd.as_mut_ptr(),
            null(),
            null(),
            0,
            EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT,
            env.as_ptr().cast(),
            cwd.as_ptr(),
            &si.StartupInfo,
            &mut pi,
        )
    };
    if ok == 0 {
        return Err(io::Error::last_os_error());
    }
    unsafe {
        drop(OwnedHandle::from_raw_handle(pi.hThread));
        Ok((
            OwnedHandle::from_raw_handle(pi.hProcess),
            job,
            pi.dwProcessId,
        ))
    }
}
