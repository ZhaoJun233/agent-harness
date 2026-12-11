use crate::{
    is_catastrophic_command,
    policy_parse::{collect_segments, split_tokens},
    policy_shell::{basename_lower, strip_leading_env_and_wrappers, strip_token_quotes},
};
use alloc::{string::String, vec::Vec};

pub enum CommandRisk {
    Blocked,
    Approval(&'static str, &'static str),
    Inspect(Vec<String>),
}

fn git(args: &[String]) -> Option<(&'static str, &'static str)> {
    let mut it = args.iter();
    let sub = loop {
        let s = it.next()?.as_str();
        match s {
            "-C" | "--git-dir" | "--work-tree" | "--namespace" | "--super-prefix" => {
                it.next();
            }
            s if s.starts_with("-c") || s.starts_with("--config-env") => {
                return Some((
                    "git_config_override",
                    "Git config override (-c) requires approval",
                ));
            }
            "--" => break it.next()?.as_str(),
            s if s.starts_with('-') => (),
            s => break s,
        }
    };
    if sub == "push" {
        return Some(("git_push", "Pushing changes to remote requires approval"));
    }
    if sub == "reset" && it.clone().any(|a| a == "--hard")
        || sub == "clean" && it.any(|a| a == "--force" || a.starts_with('-') && a.contains('f'))
    {
        return Some((
            "destructive_git",
            "Destructive git history/clean command requires approval",
        ));
    }
    None
}

fn rule(head: &str, args: &[String]) -> Option<(&'static str, &'static str)> {
    match head {
        "git" => git(args),
        "cd" | "chdir" | "pushd" | "popd" | "set-location" | "push-location" | "pop-location"
        | "sl" => Some((
            "shell_context",
            "Changing the interactive shell working directory requires approval",
        )),
        "sudo" | "su" | "runas" | "doas" => Some((
            "privilege_escalation",
            "Privilege escalation command requires approval",
        )),
        "iex" | "invoke-expression" | "start-process" | "saps" => Some((
            "shell_execution",
            "Dynamic PowerShell or process execution requires approval",
        )),
        "powershell" | "pwsh"
            if args.iter().any(|s| {
                let v = s.to_ascii_lowercase();
                v == "-ec" || v.starts_with("-e") && "-encodedcommand".starts_with(&v)
            }) =>
        {
            Some((
                "encoded_command",
                "Encoded PowerShell command requires approval",
            ))
        }
        "ssh" | "scp" | "sftp" | "rsync" | "curl" | "wget" | "irm" | "iwr"
        | "invoke-restmethod" | "invoke-webrequest" => Some((
            "network_transfer",
            "External network transfer requires approval",
        )),
        _ => None,
    }
}

pub fn review_command(command: &str) -> CommandRisk {
    if command.chars().count() > 32768 || command.contains('\0') {
        return CommandRisk::Blocked;
    }
    if is_catastrophic_command(command) {
        return CommandRisk::Blocked;
    }
    let mut paths = Vec::new();
    for seg in collect_segments(command) {
        let words = strip_leading_env_and_wrappers(&split_tokens(&seg));
        let Some(first) = words.first() else { continue };
        let h = basename_lower(first);
        let args: Vec<_> = words
            .iter()
            .skip(1)
            .map(|t| strip_token_quotes(t))
            .collect();
        if let Some((action, reason)) = rule(h.strip_suffix(".exe").unwrap_or(&h), &args) {
            return CommandRisk::Approval(action, reason);
        }
        paths.extend(words.iter().map(|t| strip_token_quotes(t)));
    }
    if command.contains([
        '`', '$', '%', ';', '|', '&', '<', '>', '!', '^', '(', ')', '{', '}', '\n', '\r',
    ]) || command.ends_with('\\')
        || !command.matches('"').count().is_multiple_of(2)
        || !command.matches('\'').count().is_multiple_of(2)
    {
        return CommandRisk::Approval(
            "unparseable_command",
            "Command requires approval (shell expansion or compound input)",
        );
    }
    CommandRisk::Inspect(paths)
}
