use super::Launch;
use std::{
    ffi::{OsStr, OsString},
    io,
    os::windows::ffi::OsStrExt,
};

pub(super) fn wide(s: &OsStr) -> io::Result<Vec<u16>> {
    let mut out: Vec<u16> = s.encode_wide().collect();
    if out.contains(&0) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "NUL in process argument",
        ));
    }
    out.push(0);
    Ok(out)
}

// Inverse of the Microsoft C runtime argv parser, including quotes and trailing backslashes.
fn quote(s: &OsStr, out: &mut Vec<u16>) -> io::Result<()> {
    let mut slashes = 0;
    out.push(34);
    for ch in s.encode_wide() {
        if ch == 0 {
            return Err(io::Error::other("NUL in process argument"));
        }
        if ch == 92 {
            slashes += 1;
            continue;
        }
        out.extend(std::iter::repeat_n(
            92,
            if ch == 34 { slashes * 2 + 1 } else { slashes },
        ));
        slashes = 0;
        out.push(ch);
    }
    out.extend(std::iter::repeat_n(92, slashes * 2));
    out.push(34);
    Ok(())
}

pub(super) fn command(l: &Launch) -> io::Result<Vec<u16>> {
    let mut out = Vec::new();
    if let Some(line) = &l.shell_line {
        // lpApplicationName pins the system executable. CMD has a distinct argv[0]
        // parser; mixed-separator or quoted paths here can become part of /c's text.
        out.extend("cmd.exe /d /v:off /s /c \"".encode_utf16());
        out.extend(wide(OsStr::new(line))?.into_iter().take_while(|v| *v != 0));
        out.push(34);
    } else {
        quote(l.exe.as_os_str(), &mut out)?;
        for arg in &l.args {
            out.push(32);
            quote(arg, &mut out)?;
        }
    }
    out.push(0);
    Ok(out)
}

pub(super) fn environment(l: &Launch) -> io::Result<Vec<u16>> {
    let mut entries: Vec<_> = l.env.iter().collect();
    entries.sort_by_cached_key(|(k, _)| k.to_string_lossy().to_uppercase());
    let mut out = Vec::new();
    for (key, val) in entries {
        let mut pair = OsString::from(key);
        pair.push("=");
        pair.push(val);
        out.extend(wide(&pair)?);
    }
    out.push(0);
    Ok(out)
}
