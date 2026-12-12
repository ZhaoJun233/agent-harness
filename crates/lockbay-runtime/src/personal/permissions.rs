use std::{
    fs::{self, OpenOptions},
    io::{self, Write},
    path::Path,
};

/// 将控制面 Bearer Token 原子安全落盘：同目录创建随机临时文件并收紧权限（Unix 0600 / Windows 仅当前用户 ACL），
/// 落盘 sync 后再原子重命名替换 `daemon.token`，防止并发读取半截令牌或跟随符号链接。
pub fn write_restricted_token(data_dir: &Path, token: &str) -> io::Result<()> {
    fs::create_dir_all(data_dir)?;
    let target = data_dir.join("daemon.token");
    let tmp_path = data_dir.join(format!(
        ".daemon.token.{}.tmp",
        uuid::Uuid::new_v4().simple()
    ));
    let res = write_temp_and_replace(&tmp_path, &target, token);
    if res.is_err() {
        let _ = fs::remove_file(&tmp_path);
    }
    res
}

fn write_temp_and_replace(tmp_path: &Path, target: &Path, token: &str) -> io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(tmp_path)?;
        file.set_permissions(fs::Permissions::from_mode(0o600))?;
        file.write_all(token.as_bytes())?;
        file.sync_all()?;
        drop(file);
        fs::rename(tmp_path, target)
    }
    #[cfg(windows)]
    {
        // 先独占新建空临时文件并锁定为仅当前用户可访问的 DACL，再写入真实令牌并原子替换目标。
        let file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(tmp_path)?;
        drop(file);
        protect(tmp_path, false)?;
        let mut file = OpenOptions::new()
            .write(true)
            .truncate(true)
            .open(tmp_path)?;
        file.write_all(token.as_bytes())?;
        file.sync_all()?;
        drop(file);
        fs::rename(tmp_path, target)
    }
}

#[cfg(windows)]
pub(super) fn protect(path: &Path, directory: bool) -> io::Result<()> {
    use std::{ffi::OsStr, os::windows::ffi::OsStrExt, ptr};
    use windows_sys::Win32::{
        Foundation::{CloseHandle, ERROR_SUCCESS, HANDLE, LocalFree},
        Security::{
            Authorization::{
                ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW,
                SE_FILE_OBJECT, SetNamedSecurityInfoW,
            },
            DACL_SECURITY_INFORMATION, GetSecurityDescriptorDacl, GetTokenInformation,
            PROTECTED_DACL_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR, TOKEN_QUERY, TOKEN_USER,
            TokenUser,
        },
        System::Threading::{GetCurrentProcess, OpenProcessToken},
    };

    let mut token: HANDLE = ptr::null_mut();
    if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) } == 0 {
        return Err(io::Error::last_os_error());
    }
    let mut len = 0u32;
    unsafe { GetTokenInformation(token, TokenUser, ptr::null_mut(), 0, &mut len) };
    let mut buf = vec![0u8; usize::try_from(len).unwrap_or(0)];
    let ok = unsafe {
        GetTokenInformation(token, TokenUser, buf.as_mut_ptr().cast(), len, &mut len) != 0
    };
    unsafe { CloseHandle(token) };
    if !ok || buf.len() < std::mem::size_of::<TOKEN_USER>() {
        return Err(io::Error::last_os_error());
    }
    let user = unsafe { &*(buf.as_ptr().cast::<TOKEN_USER>()) };
    let mut sid_wide: *mut u16 = ptr::null_mut();
    if unsafe { ConvertSidToStringSidW(user.User.Sid, &mut sid_wide) } == 0 || sid_wide.is_null() {
        return Err(io::Error::last_os_error());
    }
    let sid = unsafe {
        let mut n = 0usize;
        while *sid_wide.add(n) != 0 {
            n += 1;
        }
        let s = String::from_utf16_lossy(std::slice::from_raw_parts(sid_wide, n));
        LocalFree(sid_wide.cast());
        s
    };
    let inheritance = if directory { "OICI" } else { "" };
    let sddl: Vec<u16> = OsStr::new(&format!("D:P(A;{inheritance};FA;;;{sid})"))
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let mut sd: PSECURITY_DESCRIPTOR = ptr::null_mut();
    if unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            sddl.as_ptr(),
            1,
            &mut sd,
            ptr::null_mut(),
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    let mut dacl_present = 0;
    let mut dacl = ptr::null_mut();
    let mut dacl_defaulted = 0;
    let got_dacl = unsafe {
        GetSecurityDescriptorDacl(sd, &mut dacl_present, &mut dacl, &mut dacl_defaulted) != 0
    };
    let mut wide_path: Vec<u16> = path
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let status = if got_dacl && dacl_present != 0 {
        unsafe {
            SetNamedSecurityInfoW(
                wide_path.as_mut_ptr(),
                SE_FILE_OBJECT,
                DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
                ptr::null_mut(),
                ptr::null_mut(),
                dacl,
                ptr::null_mut(),
            )
        }
    } else {
        1
    };
    unsafe { LocalFree(sd) };
    if status != ERROR_SUCCESS {
        return Err(io::Error::from_raw_os_error(status as i32));
    }
    Ok(())
}

#[cfg(unix)]
pub(super) fn protect(path: &Path, directory: bool) -> io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(
        path,
        fs::Permissions::from_mode(if directory { 0o700 } else { 0o600 }),
    )
}

#[cfg(test)]
mod tests {
    use super::write_restricted_token;
    use std::{fs, io};

    #[test]
    fn atomic_rotation_overwrites_target_without_temp_leftovers() -> io::Result<()> {
        let dir =
            std::env::temp_dir().join(format!("lockbay-token-acl-test-{}", uuid::Uuid::new_v4()));
        for idx in 0..5 {
            let expected = format!("{idx:064x}");
            write_restricted_token(&dir, &expected)?;
            let actual = fs::read_to_string(dir.join("daemon.token"))?;
            assert_eq!(actual, expected);
            let entries: Vec<String> = fs::read_dir(&dir)?
                .filter_map(|e| e.ok())
                .map(|e| e.file_name().to_string_lossy().into_owned())
                .collect();
            assert_eq!(entries, vec!["daemon.token".to_owned()]);
        }
        let _ = fs::remove_dir_all(&dir);
        Ok(())
    }
}
