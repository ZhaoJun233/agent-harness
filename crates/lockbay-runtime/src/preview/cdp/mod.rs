mod browser;
mod client;
mod profile;
use super::{
    PreviewPool,
    design::{Capture, NoteRequest, wire::Rect},
    target::Target,
};
use base64::{Engine, engine::general_purpose::STANDARD};
use client::{Cdp, R, err};
use serde_json::{Value, json};
use std::{path::PathBuf, time::Duration};
use tokio::time::{sleep, timeout};

pub(super) async fn capture(pool: &PreviewPool, target: Target, r: &NoteRequest) -> Capture {
    let warning = |status, text: &str| Capture {
        status,
        warning: Some(text.into()),
        ..Default::default()
    };
    let Some(exe) = crate::discovery::cdp_status().executable_path else {
        return warning(
            "unavailable",
            "No local Edge/Chrome/Chromium binary detected; saved text-only design note.",
        );
    };
    let bounded = async {
        let _permit = pool.capture.acquire().await.map_err(|_| err())?;
        let _reserved = pool.reserve_target(target.address.port())?;
        let mut browser = browser::Browser::start(PathBuf::from(exe), &target)?;
        let port = loop {
            if let Some(n) = browser.port()? {
                break n;
            }
            sleep(Duration::from_millis(40)).await;
        };
        pool.reserve_debugger(port)?;
        let mut c = Cdp::connect(port, target.clone()).await?;
        for domain in ["Page.enable", "Runtime.enable", "Network.enable"] {
            c.call(domain, json!({})).await?;
        }
        c.call("Fetch.enable", json!({"patterns":[{"urlPattern":"*"}]}))
            .await?;
        c.call(
            "Target.setAutoAttach",
            json!({"autoAttach":true,"waitForDebuggerOnStart":true,"flatten":true}),
        )
        .await?;
        if r.viewport.width > 0 && r.viewport.height > 0 {
            c.call("Emulation.setDeviceMetricsOverride",json!({"width":r.viewport.width.min(4096),"height":r.viewport.height.min(4096),"deviceScaleFactor":1,"mobile":r.viewport.width<=480})).await?;
        }
        c.loaded = false;
        if c.call("Page.navigate", json!({"url":target.normalized}))
            .await?
            .get("errorText")
            .is_some()
        {
            return Err(err());
        }
        timeout(Duration::from_secs(8), async {
            while !c.loaded {
                c.next().await?;
            }
            Ok::<_, std::io::Error>(())
        })
        .await
        .map_err(|_| err())??;
        if r.scroll_x != 0 || r.scroll_y != 0 {
            let expr = format!(
                "new Promise(r=>{{window.scrollTo({},{});requestAnimationFrame(()=>requestAnimationFrame(()=>r(true)));}})",
                r.scroll_x, r.scroll_y
            );
            c.call(
                "Runtime.evaluate",
                json!({"expression":expr,"awaitPromise":true,"returnByValue":true}),
            )
            .await?;
        }
        let settled = sleep(Duration::from_millis(250));
        tokio::pin!(settled);
        loop {
            tokio::select! {
                biased;
                _ = &mut settled => break,
                frame = c.next() => { frame?; }
            }
        }
        if r.include_screenshot {
            c.capture.png = Some(screenshot(&mut c, &r.bounding_rect).await?);
        }
        if !r.include_cdp_logs {
            c.capture.console.clear();
            c.capture.network.clear();
        }
        Ok(c.capture)
    };
    match timeout(Duration::from_secs(15), bounded).await {
        Ok(Ok(c)) => c,
        Ok(Err(_)) => warning("failed", "CDP capture failed; saved text-only design note."),
        Err(_) => warning(
            "failed",
            "CDP capture timed out after 15s; saved text-only design note.",
        ),
    }
}
async fn screenshot(c: &mut Cdp, r: &Rect) -> R<Vec<u8>> {
    let vp = &c.call("Page.getLayoutMetrics", json!({})).await?["cssVisualViewport"];
    let get = |k: &str| vp.get(k).and_then(Value::as_f64).ok_or_else(err);
    let (w, h) = (
        get("clientWidth")?.min(8192.),
        get("clientHeight")?.min(8192.),
    );
    if r.width <= 0.
        || r.height <= 0.
        || r.x >= w
        || r.y >= h
        || r.x + r.width <= 0.
        || r.y + r.height <= 0.
    {
        return Err(err());
    }
    let (x, y) = ((r.x - 16.).max(0.), (r.y - 16.).max(0.));
    let clip = json!({"x":x+get("pageX")?,"y":y+get("pageY")?,"width":(r.x+r.width+16.).min(w)-x,"height":(r.y+r.height+16.).min(h)-y,"scale":1});
    let reply = c
        .call(
            "Page.captureScreenshot",
            json!({"format":"png","clip":clip}),
        )
        .await?;
    let data = reply["data"]
        .as_str()
        .filter(|s| s.len() <= 8 * 1024 * 1024 * 4 / 3 + 4)
        .ok_or_else(err)?;
    let bytes = STANDARD.decode(data).map_err(|_| err())?;
    if bytes.len() > 8 * 1024 * 1024 || !bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        return Err(err());
    }
    Ok(bytes)
}
