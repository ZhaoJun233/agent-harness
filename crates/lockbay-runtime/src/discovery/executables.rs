use std::{
    env,
    path::{Path, PathBuf},
};

pub(super) struct SearchPath {
    dirs: Vec<PathBuf>,
    #[cfg(windows)]
    extensions: Vec<String>,
}

impl SearchPath {
    pub(super) fn from_host() -> Self {
        let cwd = env::current_dir()
            .ok()
            .and_then(|p| dunce::canonicalize(p).ok());
        let dirs = env::var_os("PATH")
            .map(|s| {
                env::split_paths(&s)
                    .filter(|dir| {
                        dir.is_absolute()
                            && dunce::canonicalize(dir)
                                .is_ok_and(|p| Some(&p) != cwd.as_ref() && p.is_dir())
                    })
                    .collect()
            })
            .unwrap_or_default();
        Self {
            dirs,
            #[cfg(windows)]
            extensions: env::var("PATHEXT")
                .ok()
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| ".COM;.EXE;.BAT;.CMD;.VBS;.VBE;.JS;.JSE;.WSF;.WSH;.MSC".into())
                .split(';')
                .filter(|s| s.starts_with('.') && s[1..].bytes().all(|c| c.is_ascii_alphanumeric()))
                .map(String::from)
                .collect(),
        }
    }

    pub(super) fn cli(&self, command: &str) -> Option<PathBuf> {
        let path = Path::new(command);
        if path.is_absolute() {
            return executable(path).then(|| path.to_owned());
        }
        if path.components().count() != 1 {
            return None;
        }
        #[cfg(windows)]
        let names = {
            let mut names = Vec::new();
            if self.extensions.iter().any(|ext| {
                command
                    .to_ascii_lowercase()
                    .ends_with(&ext.to_ascii_lowercase())
            }) {
                names.push(command.to_owned());
            }
            names.extend(self.extensions.iter().map(|ext| format!("{command}{ext}")));
            names
        };
        #[cfg(not(windows))]
        let names = [command];
        self.dirs
            .iter()
            .flat_map(|p| names.iter().map(move |n| p.join(n)))
            .find(|p| executable(p))
    }

    pub(super) fn browser(&self, name: &str) -> Option<PathBuf> {
        self.dirs.iter().map(|p| p.join(name)).find_map(|p| {
            if !executable(&p) {
                return None;
            }
            #[cfg(windows)]
            {
                dunce::canonicalize(&p).ok()
            }
            // Preserve snap and other Unix wrapper basenames; argv[0] selects their application.
            #[cfg(not(windows))]
            {
                Some(p)
            }
        })
    }
}

fn executable(path: &Path) -> bool {
    #[cfg(unix)]
    {
        path.is_file() && nix::unistd::access(path, nix::unistd::AccessFlags::X_OK).is_ok()
    }
    #[cfg(not(unix))]
    {
        path.is_file()
    }
}
