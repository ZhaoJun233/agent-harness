use super::headers::csp;
use crate::artifacts::Result;
use base64::{Engine, engine::general_purpose::STANDARD};
use encoding_rs::{Encoding, UTF_8};
use lol_html::{RewriteStrSettings, element, html_content::ContentType, rewrite_str};
use sha2::{Digest, Sha256};
use std::{
    cell::Cell,
    io::{self, Read},
};

pub(super) struct Bridge {
    tag: String,
    pub hash: String,
}
impl Bridge {
    pub(super) fn new(token: &str, origins: &[String]) -> Result<Self> {
        let origins = serde_json::to_string(origins).map_err(io::Error::other)?;
        let js = include_str!("design-bridge.js")
            .replace("\r\n", "\n")
            .replace("__CHANNEL__", "\"agent-harness-design-mode\"")
            .replace("__TOKEN__", &format!("\"{token}\""))
            .replace("__ORIGINS__", &origins)
            .replace("</", "<\\/");
        Ok(Self {
            hash: format!(
                "'sha256-{}'",
                STANDARD.encode(Sha256::digest(js.as_bytes()))
            ),
            tag: format!("<script data-harness-bridge=\"design-mode-bridge\">{js}</script>"),
        })
    }
    pub(super) fn inject(
        &self,
        bytes: &[u8],
        content_type: &str,
        coding: &str,
    ) -> io::Result<Vec<u8>> {
        let mut decoded = Vec::new();
        let mut reader: Box<dyn Read + '_> = match coding.trim().to_ascii_lowercase().as_str() {
            "" | "identity" => Box::new(bytes),
            "gzip" => Box::new(flate2::read::MultiGzDecoder::new(bytes)),
            "deflate" => Box::new(flate2::read::ZlibDecoder::new(bytes)),
            "br" => Box::new(brotli::Decompressor::new(bytes, 8192)),
            _ => return Err(io::Error::other("Unknown HTML encoding")),
        };
        reader
            .by_ref()
            .take(super::forward::LIMIT as u64 + 1)
            .read_to_end(&mut decoded)?;
        if decoded.len() > super::forward::LIMIT {
            return Err(io::Error::other("Oversized HTML"));
        }
        let charset = content_type
            .split(';')
            .skip(1)
            .filter_map(|s| s.trim().split_once('='))
            .find(|(k, _)| k.trim().eq_ignore_ascii_case("charset"))
            .and_then(|(_, v)| Encoding::for_label(v.trim().trim_matches(['\'', '"']).as_bytes()));
        let encoding = charset
            .or_else(|| Encoding::for_bom(&decoded).map(|v| v.0))
            .unwrap_or_else(|| sniff(&decoded));
        let (text, _, _) = encoding.decode(&decoded);
        let inserted = Cell::new(false);
        let mut result = rewrite_str(
            &text,
            RewriteStrSettings {
                element_content_handlers: vec![
                    element!("meta[http-equiv]", |el| {
                        if el.get_attribute("http-equiv").is_some_and(|s| {
                            s.trim().eq_ignore_ascii_case("content-security-policy")
                        }) && let Some(old) = el.get_attribute("content")
                        {
                            let next = csp(&old, Some(&self.hash));
                            if next.is_empty() {
                                el.remove();
                            } else {
                                el.set_attribute("content", &next)?;
                            }
                        }
                        Ok(())
                    }),
                    element!("body", |el| {
                        if !inserted.replace(true) {
                            el.append(&self.tag, ContentType::Html);
                        }
                        Ok(())
                    }),
                ],
                ..Default::default()
            },
        )
        .map_err(io::Error::other)?;
        if !inserted.get() {
            result.push_str(&self.tag);
        }
        // The HTTP layer declares UTF-8 after rewriting (including legacy encodings).
        Ok(result.into_bytes())
    }
}
fn sniff(bytes: &[u8]) -> &'static Encoding {
    let head = String::from_utf8_lossy(&bytes[..bytes.len().min(4096)]);
    let mut charset = None;
    let _ = rewrite_str(
        &head,
        RewriteStrSettings {
            element_content_handlers: vec![element!("meta[charset]", |el| {
                if charset.is_none() {
                    charset = el
                        .get_attribute("charset")
                        .and_then(|v| Encoding::for_label(v.as_bytes()));
                }
                Ok(())
            })],
            ..Default::default()
        },
    );
    charset.unwrap_or(UTF_8)
}
