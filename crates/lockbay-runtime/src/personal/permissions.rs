use std::{
    fs::{self, OpenOptions},
    io::{self, Write},
    path::{Path, PathBuf},
};

pub(super) fn is_reparse_point(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        meta.file_attributes() & 0x400 != 0
    }
    #[cfg(not(windows))]
    {
        let _ = meta;
        false
    }
}

pub(super) fn reject_unsafe(path: &Path, expect_dir: bool) -> io::Result<Option<fs::Metadata>> {
    let meta = match fs::symlink_metadata(path) {
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(None),
        res => res?,
    };
    if meta.is_symlink() || is_reparse_point(&meta) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "unsafe symlink or reparse point",
        ));
    }
    let valid_type = if expect_dir {
        meta.is_dir()
    } else {
        meta.is_file()
    };
    if !valid_type {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "unexpected path type",
        ));
    }
    Ok(Some(meta))
}

/// 确保私有目录存在、拒绝符号链接与重解析点，并施加当前用户独占权限（Unix 0700 / Windows 继承 DACL）。
pub fn ensure_private_dir(path: &Path) -> io::Result<()> {
    if reject_unsafe(path, true)?.is_none() {
        let mut missing: Vec<PathBuf> = Vec::new();
        let mut cur = path;
        loop {
            match reject_unsafe(cur, true)? {
                Some(_) => break,
                None => {
                    missing.push(cur.to_path_buf());
                    let Some(parent) = cur.parent().filter(|p| !p.as_os_str().is_empty()) else {
                        break;
                    };
                    cur = parent;
                }
            }
        }
        for dir in missing.iter().rev() {
            match fs::create_dir(dir) {
                Ok(()) => {}
                Err(err) if err.kind() == io::ErrorKind::AlreadyExists => {}
                Err(err) => return Err(err),
            }
            if reject_unsafe(dir, true)?.is_none() {
                return Err(io::Error::new(
                    io::ErrorKind::NotFound,
                    "directory disappeared",
                ));
            }
        }
    } else if let Some(parent) = path.parent().filter(|p| p.file_name().is_some()) {
        reject_unsafe(parent, true)?;
    }
    protect(path, true)
}

/// 将控制面 Bearer Token 原子安全落盘到 `daemon.token`。
pub fn write_restricted_token(data_dir: &Path, token: &str) -> io::Result<()> {
    write_restricted_file(data_dir, "daemon.token", token)
}

/// 原子安全落盘当前用户独占文件（Unix 0600 / Windows 仅当前用户 ACL）：同目录随机临时文件落盘 sync 后原子重命名。
pub fn write_restricted_file(data_dir: &Path, name: &str, content: &str) -> io::Result<()> {
    if name.is_empty() || name.contains(['/', '\\']) {
        return Err(io::Error::other("invalid restricted file name"));
    }
    fs::create_dir_all(data_dir)?;
    let target = data_dir.join(name);
    let tmp_path = data_dir.join(format!(".{name}.{}.tmp", uuid::Uuid::new_v4().simple()));
    let res = write_temp_and_replace(&tmp_path, &target, content);
    if res.is_err() {
        let _ = fs::remove_file(&tmp_path);
    }
    res
}

pub(super) fn write_temp_and_replace(
    tmp_path: &Path,
    target: &Path,
    token: &str,
) -> io::Result<()> {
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
    use super::{ensure_private_dir, write_restricted_token};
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

    #[test]
    fn ensure_private_dir_rejects_file_and_links() -> io::Result<()> {
        let root =
            std::env::temp_dir().join(format!("lockbay-privdir-test-{}", uuid::Uuid::new_v4()));
        let logs = root.join("logs");
        ensure_private_dir(&logs)?;
        assert!(logs.is_dir());

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(fs::metadata(&logs)?.permissions().mode() & 0o777, 0o700);
        }

        let file_path = root.join("not-a-dir");
        fs::write(&file_path, b"x")?;
        assert!(ensure_private_dir(&file_path).is_err());

        let target = root.join("real-target");
        fs::create_dir(&target)?;
        let link = root.join("linked-logs");
        #[cfg(windows)]
        junction::create(&target, &link)?;
        #[cfg(unix)]
        std::os::unix::fs::symlink(&target, &link)?;
        assert!(ensure_private_dir(&link).is_err());
        assert!(ensure_private_dir(&link.join("nested")).is_err());

        let _ = fs::remove_dir_all(&root);
        Ok(())
    }
}
