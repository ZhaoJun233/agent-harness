use std::{
    fs,
    io::{self, Read},
    path::Path,
};
use toml::Spanned;

pub(super) struct Source {
    category: &'static str,
    raw: String,
}
impl Source {
    pub(super) fn defaults() -> Self {
        Self {
            category: "config.toml",
            raw: "version=1".into(),
        }
    }
    pub(super) fn parse<T: serde::de::DeserializeOwned>(&self) -> io::Result<T> {
        toml::from_str(&self.raw).map_err(|error| {
            self.at(
                error.span().map_or(0, |range| range.start),
                "invalid TOML or unexpected field",
            )
        })
    }
    pub(super) fn version(&self, field: &Spanned<i64>) -> io::Result<()> {
        if *field.get_ref() != 1 {
            return Err(self.rule(field, "unsupported version"));
        }
        Ok(())
    }
    pub(super) fn rule<T>(&self, field: &Spanned<T>, rule: &str) -> io::Error {
        self.at(field.span().start, rule)
    }
    fn at(&self, offset: usize, rule: &str) -> io::Error {
        let prefix = self.raw.get(..offset).unwrap_or_default();
        let line = prefix.matches('\n').count() + 1;
        let col = prefix
            .rsplit('\n')
            .next()
            .unwrap_or_default()
            .chars()
            .count()
            + 1;
        invalid(&format!("{}:{line}:{col}: {rule}", self.category))
    }
}
pub(super) fn invalid(message: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message.to_owned())
}
pub(super) fn check(path: &Path, dir: bool, category: &str) -> io::Result<bool> {
    let meta = match fs::symlink_metadata(path) {
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(false),
        result => result.map_err(|_| invalid(&format!("{category}: inaccessible path")))?,
    };
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return Err(invalid(&format!("{category}: reparse point")));
        }
    }
    if meta.is_symlink() || (dir && !meta.is_dir()) || (!dir && !meta.is_file()) {
        return Err(invalid(&format!("{category}: unsafe file type")));
    }
    if !dir && meta.len() > 65536 {
        return Err(invalid(&format!("{category}: exceeds 64 KiB")));
    }
    Ok(true)
}
pub(super) fn read(path: &Path, category: &'static str) -> io::Result<Option<Source>> {
    if !check(path, false, category)? {
        return Ok(None);
    }
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(0x00200000);
    }
    let mut raw = String::new();
    options
        .open(path)
        .and_then(|file| file.take(65537).read_to_string(&mut raw))
        .map_err(|_| invalid(&format!("{category}: unreadable UTF-8 file")))?;
    if raw.len() > 65536 {
        return Err(invalid(&format!("{category}: exceeds 64 KiB")));
    }
    Ok(Some(Source { category, raw }))
}
