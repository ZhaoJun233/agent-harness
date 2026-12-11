use clap::{Parser, Subcommand};
use std::{
    env,
    error::Error,
    io::{self, Write},
    time::Duration,
};
use ureq::{Agent, http::Uri};

#[derive(Parser)]
#[command(version, about = "Inspect the local Lockbay runtime")]
struct Options {
    /// Override LOCKBAY_API_URL (or the legacy HARNESS_API_URL).
    #[arg(long, global = true)]
    api_url: Option<String>,
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    Health,
    Workspaces,
}

fn origin(raw: &str) -> Result<String, Box<dyn Error>> {
    let uri = raw.parse::<Uri>()?;
    let authority = uri
        .authority()
        .ok_or("a loopback HTTP origin is required")?;
    if uri.scheme_str() != Some("http")
        || authority.as_str().contains('@')
        || !matches!(authority.host(), "localhost" | "127.0.0.1")
        || uri.query().is_some()
        || !matches!(uri.path(), "" | "/")
    {
        return Err("expected http://127.0.0.1[:port] or http://localhost[:port]".into());
    }
    let port = authority.port_u16().unwrap_or(80);
    if port == 0 || (authority.as_str().contains(':') && authority.port_u16().is_none()) {
        return Err("invalid port".into());
    }
    Ok(format!("http://127.0.0.1:{port}"))
}

fn main() -> Result<(), Box<dyn Error>> {
    let opts = Options::parse();
    let raw = opts
        .api_url
        .or_else(|| env::var("LOCKBAY_API_URL").ok())
        .or_else(|| env::var("HARNESS_API_URL").ok())
        .unwrap_or_else(|| "http://127.0.0.1:18420".into());
    let base = origin(&raw)?;
    let agent: Agent = Agent::config_builder()
        .proxy(None)
        .max_redirects(0)
        .timeout_global(Some(Duration::from_secs(5)))
        .build()
        .into();
    let route = match opts.command {
        Command::Health => "health",
        Command::Workspaces => "workspaces",
    };
    let mut response = agent
        .get(format!("{base}/api/{route}"))
        .header("X-Harness-Client", "desktop-ui")
        .call()?;
    if !response.status().is_success() {
        return Err(format!("daemon returned {}", response.status()).into());
    }
    let bytes = response
        .body_mut()
        .with_config()
        .limit(1024 * 1024)
        .read_to_vec()?;
    let payload: serde_json::Value = serde_json::from_slice(&bytes)?;
    let mut out = io::stdout().lock();
    serde_json::to_writer_pretty(&mut out, &payload)?;
    writeln!(out)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_accepts_direct_loopback_origins() -> Result<(), Box<dyn Error>> {
        assert_eq!(origin("http://localhost:1234/")?, "http://127.0.0.1:1234");
        for bad in [
            "https://localhost",
            "http://example.com",
            "http://example.com@localhost",
            "http://localhost:0",
            "http://localhost/api",
            "http://localhost/?token=x",
        ] {
            assert!(origin(bad).is_err(), "{bad}");
        }
        Ok(())
    }
}
