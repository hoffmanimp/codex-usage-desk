use crate::{
    App,
    model::{Config, DAY, day, day_start, now, read_json, save_json, text},
    quota,
};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{
    env, fs,
    path::{Path, PathBuf},
    process::Stdio,
    sync::{Arc, atomic::Ordering},
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    process::Command,
    time::timeout,
};

const CCUSAGE_VERSION: &str = "20.1.4";

// ccusage supplies token counts. Costs always come from the same local
// response ledger used by the hourly chart, sessions and weekly replay.
fn tokens_only(mut snapshot: Value) -> Value {
    if let Some(days) = snapshot["daily"].as_array_mut() {
        for day in days {
            if let Some(fields) = day.as_object_mut() {
                fields.remove("costUSD");
            }
        }
    }
    snapshot
}

pub struct History {
    pub snapshot: Value,
    pub running: bool,
    started: Option<i64>,
    completed: i64,
    pub requested: bool,
    error: Option<String>,
}
impl History {
    pub fn load(state: &Path) -> Self {
        let snapshot = read_json(&state.join("history.json"))
            .ok()
            .filter(|v| v["daily"].is_array())
            .map(tokens_only)
            .unwrap_or_default();
        Self {
            completed: snapshot["capturedAt"].as_i64().unwrap_or(0),
            snapshot,
            running: false,
            started: None,
            requested: false,
            error: None,
        }
    }
    pub fn status(&self, ready: bool, changed: i64, t: i64) -> Value {
        let h = &self.snapshot;
        let captured = h["capturedAt"].as_i64().unwrap_or(0);
        let source = h["sourceCapturedAt"].as_i64().unwrap_or(captured);
        json!({"running":self.running,"preparing":!ready,"error":self.error,"startedAt":self.started,
            "capturedAt":h["capturedAt"],"durationMs":h["durationMs"],"sourceCapturedAt":source,"version":h["version"],
            "nextAutoAfter":self.completed+900_000,"pending":captured>0&&(changed>source||day_start(captured)!=day_start(t))})
    }
    pub fn schedule(app: &Arc<App>, manual: bool) -> bool {
        let view = app.view();
        let mut h = app.history.lock().unwrap();
        if h.running {
            return false;
        }
        if manual {
            h.requested = true;
        }
        if !view.ready || app.paused.load(Ordering::Relaxed) {
            return false;
        }
        let t = now();
        let stale = h.status(true, view.last_changed, t)["pending"] == true;
        let visible = t - app.visible.load(Ordering::Relaxed) < 45000;
        let initial = h.snapshot["sourceVersion"] != 3
            || h.snapshot["version"] != CCUSAGE_VERSION
            || day_start(h.snapshot["capturedAt"].as_i64().unwrap_or(0)) != day_start(t);
        let due = h.completed == 0 || t - h.completed >= 900_000;
        if !(h.requested
            || (initial && h.started.is_none())
            || (visible && due && (stale || initial)))
        {
            return false;
        }
        h.requested = false;
        h.running = true;
        h.error = None;
        h.started = Some(t);
        let app = app.clone();
        tokio::spawn(async move {
            let result = tokio::select! {
                v=run_history(&app.cfg,t)=>Some(v),
                _=async{
                    while !app.paused.load(Ordering::Relaxed)&&!app.closing.load(Ordering::Relaxed){
                        tokio::time::sleep(Duration::from_millis(200)).await;
                    }
                }=>None
            };
            let mut h = app.history.lock().unwrap();
            h.running = false;
            let Some(result) = result else {
                h.requested = true;
                return;
            };
            h.completed = now();
            match result {
                Ok(v) => h.snapshot = v,
                Err(e) => {
                    h.error = Some(
                        match e.to_string().as_str() {
                            "missing" => "未找到 ccusage，请检查安装目录。",
                            "timeout" => "历史汇总超过 90 秒，已停止；旧快照继续可用。",
                            _ => "历史汇总未完成；旧快照继续可用。",
                        }
                        .into(),
                    )
                }
            }
        });
        true
    }
}
fn cli(name: &str) -> String {
    format!("{name}{}", env::consts::EXE_SUFFIX)
}
fn platform() -> (&'static str, &'static str) {
    let os = if cfg!(windows) {
        "win32"
    } else if cfg!(target_os = "macos") {
        "darwin"
    } else {
        "linux"
    };
    let arch = if cfg!(target_arch = "aarch64") {
        "arm64"
    } else {
        "x64"
    };
    (os, arch)
}
pub fn ccusage(root: &Path) -> Option<PathBuf> {
    let name = cli("ccusage");
    let (os, arch) = platform();
    [
        root.join("bin").join(&name),
        root.join(format!("node_modules/@ccusage/ccusage-{os}-{arch}/bin"))
            .join(name),
    ]
    .into_iter()
    .find(|f| f.is_file())
}
async fn run_history(cfg: &Config, start: i64) -> Result<Value> {
    let bin = ccusage(&cfg.root).context("missing")?;
    let mut cmd = Command::new(bin);
    cmd.args([
        "codex",
        "daily",
        "--since",
        &day(day_start(start) - 29 * DAY),
        "--until",
        &day(start),
        "--timezone",
        "Asia/Shanghai",
        "--json",
        "--offline",
    ])
    .env("CODEX_HOME", cfg.state.join("history-source"))
    .env("NO_COLOR", "1")
    .env("RAYON_NUM_THREADS", "1")
    .stdin(Stdio::null())
    .stderr(Stdio::null())
    .stdout(Stdio::piped())
    .kill_on_drop(true);
    #[cfg(windows)]
    cmd.creation_flags(0x08000000 | 0x40);
    let mut child = cmd.spawn()?;
    let mut out = Vec::new();
    timeout(Duration::from_secs(90), async {
        child
            .stdout
            .take()
            .context("pipe")?
            .take(4 * 1024 * 1024 + 1)
            .read_to_end(&mut out)
            .await?;
        ensure!(out.len() <= 4 * 1024 * 1024, "oversize");
        ensure!(child.wait().await?.success(), "ccusage failed");
        Ok::<_, anyhow::Error>(())
    })
    .await
    .context("timeout")??;
    let value = tokens_only(serde_json::from_slice(&out)?);
    ensure!(value["daily"].is_array(), "bad overview");
    let t = now();
    let snapshot = json!({"daily":value["daily"],"capturedAt":t,"sourceCapturedAt":start,"durationMs":t-start,
        "version":CCUSAGE_VERSION,"timezone":"Asia/Shanghai","offline":true,"sourceVersion":3});
    save_json(&cfg.state.join("history.json"), &snapshot)?;
    Ok(snapshot)
}

#[derive(Default)]
pub struct Credits {
    pub forecast: crate::forecast::Series,
    pub refresh: crate::refresh::Schedule,
    pub windows: Vec<Value>,
    quota_checked: Option<i64>,
    count: Option<u64>,
    updated: Option<i64>,
    attempt: i64,
    running: bool,
    error: Option<&'static str>,
}
fn count(v: &Value) -> Result<Option<u64>> {
    if v.is_null() {
        return Ok(None);
    }
    Ok(Some(
        v.as_u64()
            .filter(|n| *n < 1 << 53)
            .context("invalid_response")?,
    ))
}
pub fn reset_count(result: &Value) -> Result<Option<u64>> {
    let v = &result["rateLimitResetCredits"];
    ensure!(v.is_null() || v.is_object(), "invalid_response");
    count(&v["availableCount"])
}
impl Credits {
    pub fn load(dir: &Path) -> Self {
        let mut credits = Self {
            refresh: crate::refresh::Schedule::load(dir),
            ..Self::default()
        };
        let file = dir.join("reset-credits.json");
        if !file.exists() {
            return credits;
        }
        if fs::metadata(&file).is_ok_and(|m| m.len() <= 4096)
            && let Ok(v) = read_json(&file)
            && v["version"] == 1
            && v.get("count").is_some()
            && let Ok(n) = count(&v["count"])
            && let Some(at) = v["updatedAt"]
                .as_i64()
                .filter(|t| *t > 0 && *t <= now() + 60000)
        {
            return Self {
                count: n,
                updated: Some(at),
                attempt: at,
                ..credits
            };
        }
        credits.error = Some("cache_unavailable");
        credits
    }
    pub fn status(&self) -> Value {
        json!({"count":self.count,"updatedAt":self.updated,"observedAt":now(),"manualAvailableAt":if self.attempt>0{self.attempt+30000}else{0},
            "running":self.running,"loaded":true,"error":self.error,"refresh":self.refresh.status(),
            "quotaCheckedAt":self.quota_checked,"quotaReturned":!self.windows.is_empty()})
    }
    pub fn start(app: Arc<App>, manual: bool) -> Option<tokio::task::JoinHandle<()>> {
        {
            let mut c = app.credits.lock().unwrap();
            let at = now();
            if !matches!(app.mode, crate::Mode::Codex | crate::Mode::Agy)
                || app.closing.load(Ordering::Relaxed)
                || c.running
                || at - c.attempt < 30000
            {
                return None;
            }
            if !manual {
                if app.paused.load(Ordering::Relaxed) {
                    return None;
                }
                let ready = if app.mode == crate::Mode::Agy {
                    c.refresh.agy_due(at, c.attempt == 0)
                } else {
                    c.refresh.ready(at, &app.view().quota)
                };
                if !ready {
                    return None;
                }
            }
            c.running = true;
            c.attempt = at;
            c.error = None;
        }
        Some(tokio::spawn(async move {
            let result = timeout(Duration::from_secs(15), async {
                if app.mode == crate::Mode::Agy {
                    crate::agy::query(&app.cfg.state)
                        .await
                        .map(|(at, windows)| AccountReading {
                            at,
                            windows,
                            count: Ok(None),
                        })
                } else {
                    query_account(&app.cfg.home).await
                }
            })
            .await;
            let mut c = app.credits.lock().unwrap();
            c.running = false;
            let success = matches!(&result, Ok(Ok(r)) if r.count.is_ok());
            c.refresh.complete(now(), success);
            match result {
                Ok(Ok(reading)) => {
                    let Ok(count) = reading.count else {
                        c.error = Some("invalid_response");
                        return;
                    };
                    for q in &reading.windows {
                        c.forecast.add(q, reading.at);
                    }
                    c.windows = reading.windows;
                    c.quota_checked = Some(reading.at);
                    if app.mode == crate::Mode::Agy {
                        app.rescan.store(true, Ordering::Relaxed);
                        return;
                    }
                    c.count = count;
                    c.updated = Some(reading.at);
                    if save_json(
                        &app.cfg.state.join("reset-credits.json"),
                        &json!({"version":1,"count":c.count,"updatedAt":c.updated}),
                    )
                    .is_err()
                    {
                        c.error = Some("cache_write_failed");
                    }
                }
                Err(_) => c.error = Some("timeout"),
                Ok(Err(e)) => {
                    c.error = Some(match e.to_string().as_str() {
                        "client_missing" => "client_missing",
                        "not_signed_in" => "not_signed_in",
                        "invalid_response" => "invalid_response",
                        "client_unavailable" => "client_unavailable",
                        _ => "query_failed",
                    })
                }
            }
        }))
    }
}
fn codex() -> Option<PathBuf> {
    if let Some(path) = env::var_os("CODEX_DESK_CODEX_BIN").filter(|s| !s.is_empty()) {
        let file = PathBuf::from(path);
        return (file.is_absolute() && file.is_file()).then_some(file);
    }
    let name = cli("codex");
    let (os, arch) = platform();
    let suffix = match os {
        "win32" => "pc-windows-msvc",
        "darwin" => "apple-darwin",
        _ => "unknown-linux-musl",
    };
    let vendor = format!("vendor/{}-{suffix}", env::consts::ARCH);
    let mut dirs: Vec<_> = env::split_paths(&env::var_os("PATH").unwrap_or_default()).collect();
    if let Some(p) = env::var_os("APPDATA") {
        dirs.push(PathBuf::from(p).join("npm"))
    }
    #[cfg(windows)]
    if let Some(p) = env::var_os("LOCALAPPDATA") {
        dirs.push(PathBuf::from(p).join("OpenAI/Codex/bin"));
    }
    for dir in dirs.into_iter().filter(|v| v.is_absolute()) {
        let root = dir.join("node_modules/@openai/codex");
        for base in [
            dir.clone(),
            root.join(format!("node_modules/@openai/codex-{os}-{arch}"))
                .join(&vendor)
                .join("bin"),
            root.join(&vendor).join("bin"),
            dir.join(format!("node_modules/@openai/codex-{os}-{arch}"))
                .join(&vendor)
                .join("bin"),
        ] {
            let file = base.join(&name);
            if file.is_file() {
                return Some(file);
            }
        }
    }
    None
}
struct AccountReading {
    at: i64,
    windows: Vec<Value>,
    count: Result<Option<u64>>,
}
async fn query_account(home: &Path) -> Result<AccountReading> {
    let mut cmd = Command::new(codex().context("client_missing")?);
    cmd.args(["app-server", "--listen", "stdio://"])
        .env("CODEX_HOME", home)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    #[cfg(windows)]
    cmd.creation_flags(0x08000000);
    let mut child = cmd.spawn().context("client_unavailable")?;
    let mut pipe = child.stdin.take().context("client_unavailable")?;
    let mut output = BufReader::new(
        child
            .stdout
            .take()
            .context("client_unavailable")?
            .take(4 * 1024 * 1024),
    );
    let init = json!({"method":"initialize","id":"desk-init","params":{"clientInfo":{"name":"codex_usage_desk","title":"Codex Usage Desk","version":env!("CARGO_PKG_VERSION")},"capabilities":{"experimentalApi":true}}});
    pipe.write_all(format!("{init}\n").as_bytes()).await?;
    let mut expected = "desk-init";
    let mut line = String::new();
    loop {
        line.clear();
        ensure!(output.read_line(&mut line).await? > 0, "client_unavailable");
        ensure!(line.len() <= 1024 * 1024, "invalid_response");
        if line.trim().is_empty() {
            continue;
        }
        let v: Value = serde_json::from_str(&line).context("invalid_response")?;
        if v.get("method").is_some() || v["id"] != expected {
            continue;
        }
        if !v["error"].is_null() {
            let msg = text(&v["error"]["message"]).to_lowercase();
            if [
                "not logged",
                "not authenticated",
                "sign in",
                "unauthenticated",
            ]
            .iter()
            .any(|word| msg.contains(word))
            {
                anyhow::bail!("not_signed_in")
            }
            anyhow::bail!("query_failed")
        }
        let result = v.get("result").context("invalid_response")?;
        if expected == "desk-limits" {
            ensure!(
                result.is_object()
                    && ["rateLimits", "rateLimitsByLimitId", "rateLimitResetCredits"]
                        .iter()
                        .any(|key| result.get(*key).is_some()),
                "invalid_response"
            );
            let at = now();
            return Ok(AccountReading {
                at,
                windows: quota::account_windows(result, at),
                count: reset_count(result),
            });
        }
        expected = "desk-limits";
        pipe.write_all(b"{\"method\":\"initialized\",\"params\":{}}\n{\"method\":\"account/rateLimits/read\",\"id\":\"desk-limits\"}\n").await?;
    }
}
