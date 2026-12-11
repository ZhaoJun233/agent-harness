use crate::{Result, architecture, budgets};
use std::{
    env,
    io::ErrorKind,
    path::{Path, PathBuf},
    process::Command,
};

fn program(bin: &str) -> PathBuf {
    if cfg!(windows) && matches!(bin, "pnpm" | "knip") {
        for dir in env::split_paths(&env::var_os("PATH").unwrap_or_default()) {
            for ext in ["exe", "cmd", "bat"] {
                let path = dir.join(bin).with_extension(ext);
                if path.is_file() {
                    return path;
                }
            }
        }
    }
    bin.into()
}

pub(super) fn run(dir: &Path, bin: &str, args: &[&str]) -> Result {
    eprintln!("==> {bin} {}", args.join(" "));
    let status = Command::new(program(bin))
        .args(args)
        .current_dir(dir)
        .status()
        .map_err(|e| format!("{bin}: {e}"))?;
    if status.success() {
        Ok(())
    } else {
        Err(format!("{bin} {}: {status}", args.join(" ")).into())
    }
}

fn installed(dir: &Path, bin: &str) -> Result<bool> {
    match Command::new(program(bin))
        .arg("--version")
        .current_dir(dir)
        .output()
    {
        Ok(out) if out.status.success() => Ok(true),
        Ok(out) => Err(format!(
            "{bin} --version failed: {}",
            String::from_utf8_lossy(&out.stderr)
        )
        .into()),
        Err(e) if e.kind() == ErrorKind::NotFound => {
            eprintln!("[NOT INSTALLED] {bin}; optional check not run");
            Ok(false)
        }
        Err(e) => Err(e.into()),
    }
}

pub(super) fn tools(root: &Path) -> Result {
    for name in [
        "cargo-nextest",
        "cargo-deny",
        "cargo-machete",
        "ast-grep",
        "knip",
    ] {
        if installed(root, name)? {
            eprintln!("[AVAILABLE] {name}");
        }
    }
    Ok(())
}

pub(super) fn tier1(root: &Path) -> Result {
    architecture::check(root)?;
    budgets::check(root)?;
    run(root, "cargo", &["check", "--workspace", "--locked"])?;
    if installed(root, "cargo-nextest")? {
        run(
            root,
            "cargo",
            &["nextest", "run", "--locked", "-p", "lockbay-core"],
        )?;
    } else {
        run(root, "cargo", &["test", "--locked", "-p", "lockbay-core"])?;
    }
    let fe = root.join("frontend");
    run(&fe, "pnpm", &["exec", "biome", "check", "src", "tests"])?;
    for config in ["tsconfig.app.json", "tsconfig.test.json"] {
        run(&fe, "pnpm", &["exec", "tsc", "-p", config, "--noEmit"])?;
    }
    run(root, "node", &["scripts/check_ts_budgets.mjs"])
}

pub(super) fn rust_checks(root: &Path) -> Result {
    architecture::check(root)?;
    budgets::check(root)?;
    run(root, "cargo", &["fmt", "--all", "--check"])?;
    run(
        root,
        "cargo",
        &[
            "clippy",
            "--locked",
            "--workspace",
            "--all-targets",
            "--",
            "-D",
            "warnings",
        ],
    )?;
    run(root, "cargo", &["test", "--locked", "--workspace"])?;
    if installed(root, "cargo-deny")? {
        run(root, "cargo", &["deny", "--locked", "check"])?;
    }
    if installed(root, "cargo-machete")? {
        run(root, "cargo", &["machete"])?;
    }
    let fe = root.join("frontend");
    if installed(&fe, "knip")? {
        run(&fe, "knip", &[])?;
    }
    Ok(())
}
