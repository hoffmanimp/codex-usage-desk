//! Manual checks only. All modes check the same public stable release.
use crate::VERSION;
use reqwest::{Client, StatusCode, redirect::Policy};
use semver::Version;
use serde_json::{Value, json};
use std::time::Duration;

const LATEST: &str = "https://api.github.com/repos/hoffmanimp/codex-usage-desk/releases/latest";
const MAX_BYTES: usize = 256 * 1024;

fn release(body: &[u8], current: &str) -> Option<Value> {
    let v: Value = serde_json::from_slice(body).ok()?;
    if v["draft"] != false || v["prerelease"] != false {
        return None;
    }
    let tag = v["tag_name"].as_str()?;
    let version = Version::parse(tag.strip_prefix('v').unwrap_or(tag)).ok()?;
    if !version.pre.is_empty() || !version.build.is_empty() {
        return None;
    }
    let installed = Version::parse(current).ok()?;
    let notes: String = v["body"]
        .as_str()
        .unwrap_or_default()
        .chars()
        .take(6000)
        .collect();
    Some(json!({
        "current":current, "latest":version.to_string(),
        "available":version > installed, "notes":notes,
    }))
}

pub async fn check() -> Result<Value, &'static str> {
    let client = Client::builder()
        .redirect(Policy::none())
        .timeout(Duration::from_secs(10))
        .user_agent("Codex-Usage-Desk")
        .build()
        .map_err(|_| "unavailable")?;
    let mut response = client
        .get(LATEST)
        .header("Accept", "application/vnd.github+json")
        .send()
        .await
        .map_err(|_| "unavailable")?;
    match response.status() {
        StatusCode::TOO_MANY_REQUESTS | StatusCode::FORBIDDEN => return Err("rate_limited"),
        StatusCode::OK => {}
        _ => return Err("unavailable"),
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| "unavailable")? {
        if bytes.len() + chunk.len() > MAX_BYTES {
            return Err("invalid_release");
        }
        bytes.extend_from_slice(&chunk);
    }
    release(&bytes, VERSION).ok_or("invalid_release")
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn checks_only_stable_versions_and_returns_no_remote_urls() {
        let make = |tag: &str, draft: bool, pre: bool| {
            let v = json!({"tag_name":tag,"draft":draft,"prerelease":pre,
                "html_url":"https://invalid.example","body":"Release notes"});
            release(v.to_string().as_bytes(), "0.9.2")
        };
        let v = make("v0.10.0", false, false).unwrap();
        assert_eq!(v["available"], true);
        assert_eq!(v["latest"], "0.10.0");
        assert_eq!(v["notes"], "Release notes");
        assert!(v.get("html_url").is_none());
        assert_eq!(make("0.9.2", false, false).unwrap()["available"], false);
        assert_eq!(make("v0.8.0", false, false).unwrap()["available"], false);
        assert!(make("v0.10.0", true, false).is_none());
        assert!(make("v0.10.0", false, true).is_none());
        for tag in ["v0.10.0-beta.2", "v0.10.0+test", "nightly", "v1.2.3/other"] {
            assert!(make(tag, false, false).is_none());
        }
        assert!(release(b"{}", VERSION).is_none());
    }
}
