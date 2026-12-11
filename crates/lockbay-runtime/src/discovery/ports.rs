use super::{LocalPort, PortList};
use std::{net::Ipv4Addr, time::Duration};
use tokio::{net::TcpStream, task::JoinSet, time::timeout};

const CANDIDATES: [(u16, &str); 10] = [
    (3000, "Dev Server (3000)"),
    (3001, "Dev Server (3001)"),
    (4173, "Vite Preview (4173)"),
    (4200, "Angular (4200)"),
    (4321, "Astro (4321)"),
    (5173, "Vite (5173)"),
    (5174, "Vite (5174)"),
    (8000, "HTTP Server (8000)"),
    (8080, "HTTP Server (8080)"),
    (8888, "HTTP Server (8888)"),
];

/// Only check known development ports on IPv4 loopback. Never send application data.
pub async fn preview_ports(reserved: &[u16]) -> PortList {
    let mut pending = JoinSet::new();
    for (port, label) in CANDIDATES
        .into_iter()
        .filter(|(p, _)| !reserved.contains(p))
    {
        pending.spawn(async move {
            let _socket = timeout(
                Duration::from_millis(150),
                TcpStream::connect((Ipv4Addr::LOCALHOST, port)),
            )
            .await
            .ok()?
            .ok()?;
            Some(LocalPort {
                port,
                url: format!("http://127.0.0.1:{port}"),
                label,
            })
        });
    }
    let mut ports = Vec::new();
    while let Some(result) = pending.join_next().await {
        if let Ok(Some(p)) = result {
            ports.push(p);
        }
    }
    ports.sort_by_key(|p| p.port);
    PortList { ports }
}
