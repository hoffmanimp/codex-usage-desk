use reqwest::blocking::Client;
use rusqlite::Connection;
use serde_json::{Value, json};
use std::{
    fs,
    io::Write,
    net::TcpListener,
    path::Path,
    process::{Child, Command, Stdio},
    thread,
    time::{Duration, Instant},
};
use tempfile::TempDir;

struct Fixture {
    dir: TempDir,
    client: Client,
    child: Child,
    base: String,
}
impl Fixture {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir_all(dir.path().join("home/sessions")).unwrap();
        fs::create_dir_all(dir.path().join("state/pricing")).unwrap();
        fs::write(
            dir.path().join("state/pricing/state.json"),
            json!({"schema":1,"nextCheck":4102444800000_i64,"versions":[],"sources":{}})
                .to_string(),
        )
        .unwrap();
        Self::start(dir)
    }
    fn start(dir: TempDir) -> Self {
        let port = TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap()
            .port();
        let client = Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(8))
            .build()
            .unwrap();
        let mut cmd = Command::new(env!("CARGO_BIN_EXE_codex-usage-desk"));
        cmd.arg("--server")
            .env("CODEX_HOME", dir.path().join("home"))
            .env("CODEX_DESK_STATE", dir.path().join("state"))
            .env("CODEX_DESK_PORT", port.to_string())
            .env("CODEX_DESK_CODEX_BIN", dir.path().join("nonexistent"))
            .stdin(Stdio::null())
            .stdout(Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x08000000);
        }
        let child = cmd.spawn().unwrap();
        let fixture = Self {
            dir,
            client,
            child,
            base: format!("http://127.0.0.1:{port}"),
        };
        fixture.until(|d| d["collector"]["sourceReady"] == true);
        fixture
    }
    fn url(&self, s: &str) -> String {
        format!("{}{}", self.base, s)
    }
    fn state(&self) -> &Path {
        self.dir.path()
    }
    fn log(&self, s: &str) -> std::path::PathBuf {
        self.dir.path().join("home/sessions").join(s)
    }
    fn until(&self, check: impl Fn(&Value) -> bool) -> Value {
        let t = Instant::now();
        loop {
            if let Ok(resp) = self
                .client
                .get(self.url("/api/data?days=7&periods=all"))
                .send()
                && let Ok(v) = serde_json::from_slice::<Value>(&resp.bytes().unwrap())
                && check(&v)
            {
                return v;
            }
            assert!(
                t.elapsed() < Duration::from_secs(25),
                "dashboard did not reach expected state"
            );
            thread::sleep(Duration::from_millis(150));
        }
    }
    fn stop(&mut self) {
        if self.child.try_wait().unwrap().is_some() {
            return;
        }
        if let Ok(raw) = fs::read(self.state().join("state/server.json")) {
            let v: Value = serde_json::from_slice(&raw).unwrap();
            fs::write(
                self.state()
                    .join("state")
                    .join(format!("stop-{}", v["instanceId"].as_str().unwrap())),
                "",
            )
            .unwrap();
            for _ in 0..60 {
                if self.child.try_wait().unwrap().is_some() {
                    return;
                }
                thread::sleep(Duration::from_millis(100));
            }
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        self.stop();
    }
}
fn source(id: &str) -> String {
    let now = chrono::Utc::now() - chrono::Duration::seconds(4);
    let mut lines = String::new();
    for (kind, body) in [
        (
            "session_meta",
            json!({"id":"fixture","cwd":"C:/fixture","instructions":"PRIVATE SYSTEM"}),
        ),
        (
            "turn_context",
            json!({"model":"gpt-6.3-astra","service_tier":"priority","prompt":"PRIVATE PROMPT"}),
        ),
        ("event_msg", json!({"type":"task_started"})),
        (
            "response_item",
            json!({"type":"message","role":"assistant","id":id,"content":"PRIVATE ANSWER"}),
        ),
        (
            "token_usage_record",
            json!({"thread_id":"fixture","response_id":id,"usage":{"input_tokens":1000,"cached_input_tokens":700,"output_tokens":100,"reasoning_output_tokens":40,"cache_write_input_tokens":0,"total_tokens":1100}}),
        ),
    ] {
        lines.push_str(
            &json!({"type":kind,"timestamp":now.to_rfc3339(),"payload":body}).to_string(),
        );
        lines.push('\n');
    }
    lines
}
#[test]
fn local_api_enforces_origin_method_and_token_and_serves_the_ui() {
    let f = Fixture::new();
    let data = f.until(|_| true);
    let c = &f.client;
    assert_eq!(data["otherPeriods"].as_array().unwrap().len(), 2);
    assert_eq!(
        c.get(f.url("/api/data"))
            .header("Origin", "https://example.invalid")
            .send()
            .unwrap()
            .status(),
        403
    );
    assert_eq!(
        c.get(f.url("/api/health"))
            .header("Host", "example.invalid")
            .send()
            .unwrap()
            .status(),
        403
    );
    assert_eq!(
        c.post(f.url("/api/pause?value=true"))
            .send()
            .unwrap()
            .status(),
        403
    );
    assert_eq!(
        c.get(f.url("/.state/server.json")).send().unwrap().status(),
        404
    );
    assert_eq!(
        c.get(f.url("/api/sessions?days=9"))
            .send()
            .unwrap()
            .status(),
        400
    );
    assert_eq!(
        c.get(f.url("/api/quota/history?days=7&bucket=..%2Fbad"))
            .send()
            .unwrap()
            .status(),
        400
    );
    let img = c.head(f.url("/assets/cloudsea.png")).send().unwrap();
    assert_eq!(img.status(), 200);
    assert_eq!(img.headers()["content-type"], "image/png");
    assert_eq!(
        c.get(f.url("/assets/cloudsea.png"))
            .header("if-none-match", &img.headers()["etag"])
            .send()
            .unwrap()
            .status(),
        304
    );
    let page = c.get(f.url("/")).send().unwrap();
    assert!(
        page.headers()["content-security-policy"]
            .to_str()
            .unwrap()
            .contains("connect-src 'self'")
    );
    assert!(page.text().unwrap().contains("id=\"periods\""));
    let post = |s: &str| {
        c.post(f.url(s))
            .header("x-desk-token", data["nonce"].as_str().unwrap())
            .send()
            .unwrap()
    };
    assert!(post("/api/pause?value=true").status().is_success());
    f.until(|d| d["collector"]["paused"] == true);
    assert!(post("/api/pause?value=false").status().is_success());
    let v: Value =
        serde_json::from_slice(&post("/api/reset-credits/refresh").bytes().unwrap()).unwrap();
    assert_eq!(v["resetCredits"]["error"], "client_missing");
    assert_eq!(post("/api/reset-credits/refresh").status(), 202);
}
#[cfg(windows)]
#[test]
#[ignore = "requires an interactive Windows desktop with WebView2"]
fn closing_the_only_window_stops_the_attached_service() {
    use std::os::windows::process::CommandExt;
    let mut f = Fixture::new();
    let pid = f.child.id();
    let activate = || {
        let mut second = Command::new(env!("CARGO_BIN_EXE_codex-usage-desk"))
            .env("CODEX_HOME", f.state().join("home"))
            .env("CODEX_DESK_STATE", f.state().join("state"))
            .env("CODEX_DESK_PORT", f.base.rsplit(':').next().unwrap())
            .creation_flags(0x08000000)
            .spawn()
            .unwrap();
        for _ in 0..100 {
            if let Some(status) = second.try_wait().unwrap() {
                assert!(status.success());
                return;
            }
            thread::sleep(Duration::from_millis(100));
        }
        let _ = second.kill();
        let _ = second.wait();
        panic!("Duplicate launch did not attach to the running instance");
    };
    let window = |close: bool| {
        let script = r#"
            $app = Get-Process -Id ([int]$env:DESK_TEST_PID) -ErrorAction Stop
            for ($n = 0; $n -lt 150; $n++) {
                $app.Refresh()
                if ($app.MainWindowTitle -eq 'Codex Usage Desk' -and (Test-Path -LiteralPath $env:DESK_TEST_PROFILE)) {
                    if ($env:DESK_TEST_CLOSE -eq 'true' -and -not $app.CloseMainWindow()) { exit 2 }
                    exit 0
                }
                Start-Sleep -Milliseconds 100
            }
            exit 1
        "#;
        let status = Command::new("powershell.exe")
            .args(["-NoProfile", "-NonInteractive", "-Command", script])
            .env("DESK_TEST_PID", pid.to_string())
            .env("DESK_TEST_PROFILE", f.state().join("state/webview2"))
            .env("DESK_TEST_CLOSE", close.to_string())
            .creation_flags(0x08000000)
            .status()
            .unwrap();
        assert!(status.success(), "Desktop window did not open or close");
    };
    activate();
    window(false);
    assert!(f.state().join("state/webview2").is_dir());
    activate();
    f.until(|v| v["collector"]["sourceReady"] == true);
    window(true);
    for _ in 0..120 {
        if let Some(status) = f.child.try_wait().unwrap() {
            assert!(status.success());
            assert!(!f.state().join("state/server.json").exists());
            assert!(f.client.get(f.url("/api/health")).send().is_err());
            return;
        }
        thread::sleep(Duration::from_millis(100));
    }
    panic!("Dashboard service remained running after closing the window");
}
#[test]
fn quota_only_events_keep_both_windows_without_creating_usage_or_extra_history() {
    let f = Fixture::new();
    let start = f.until(|_| true)["quotaStatus"]["startedAt"]
        .as_i64()
        .unwrap();
    let five = json!({"used_percent":30,"window_minutes":300,"resets_at":start/1000+5000});
    let week = json!({"used_percent":8,"window_minutes":10080,"resets_at":start/1000+36000});
    let line = |at, primary: &Value, secondary: &Value| {
        json!({"timestamp":at,"type":"event_msg",
        "payload":{"type":"token_count","info":null,"rate_limits":{"limit_id":"codex",
        "primary":primary,"secondary":secondary,"credits":{"private":"PRIVATE"}}}})
        .to_string()
            + "\n"
    };
    fs::write(
        f.log("quota.jsonl"),
        line(start - 1000, &five, &week) + &line(start, &week, &Value::Null),
    )
    .unwrap();
    let v = f.until(|d| d["quota"]["time"] == start);
    assert_eq!(v["quota"]["primary"]["minutes"], 10080.);
    assert_eq!(v["quota"]["secondary"]["minutes"], 300.);
    assert_eq!(v["quota"]["secondary"]["observedAt"], start - 1000);
    assert_eq!(v["recent"], json!([]));
    assert!(!v.to_string().contains("PRIVATE"));
    let h: Value = serde_json::from_slice(
        &f.client
            .get(f.url("/api/quota/history?days=1&bucket=codex"))
            .send()
            .unwrap()
            .bytes()
            .unwrap(),
    )
    .unwrap();
    assert_eq!(h["observations"], 1);
    assert!(h["points"][0]["secondary"].is_null());
}
#[test]
fn split_lines_archives_and_checkpoints_keep_one_ledger_entry() {
    let mut f = Fixture::new();
    let data = source("one");
    let bytes = data.as_bytes();
    let p = f.log("raw.jsonl");
    fs::write(&p, &bytes[..bytes.len() - 5]).unwrap();
    let v = f.until(|v| v["collector"]["files"] == 1).clone();
    assert_eq!(v["recent"].as_array().unwrap().len(), 0);
    fs::OpenOptions::new()
        .append(true)
        .open(&p)
        .unwrap()
        .write_all(&bytes[bytes.len() - 5..])
        .unwrap();
    let split = bytes.len() / 2;
    let compressed = [
        zstd::encode_all(&bytes[..split], 1).unwrap(),
        zstd::encode_all(&bytes[split..], 1).unwrap(),
    ]
    .concat();
    fs::write(f.log("archived.jsonl.zst"), &compressed).unwrap();
    let d = f.until(|v| {
        v["collector"]["files"] == 2 && v["recent"].as_array().is_some_and(|v| v.len() == 1)
    });
    assert_eq!(d["recent"][0]["total"], 1100);
    assert_eq!(d["recent"][0]["tier"], "priority");
    for file in fs::read_dir(f.state().join("state/history-source/sessions")).unwrap() {
        assert!(
            !fs::read_to_string(file.unwrap().path())
                .unwrap()
                .contains("PRIVATE")
        );
    }
    let p = f.log("truncated.jsonl.zst");
    let archive = zstd::encode_all(source("two").as_bytes(), 1).unwrap();
    fs::write(&p, &archive[..archive.len() - 4]).unwrap();
    let v = f.until(|v| v["collector"]["failedFiles"] == 1);
    assert_eq!(v["collector"]["sourceReady"], false);
    assert_eq!(v["recent"].as_array().unwrap().len(), 1);
    fs::write(p, archive).unwrap();
    f.until(|v| {
        v["collector"]["sourceReady"] == true && v["recent"].as_array().unwrap().len() == 2
    });
    f.stop();
    let root = std::mem::replace(&mut f.dir, tempfile::tempdir().unwrap());
    let reopened = Fixture::start(root);
    let v = reopened.until(|v| v["collector"]["sourceReady"] == true);
    assert_eq!(v["collector"]["bytesRead"], 0);
    assert_eq!(v["recent"].as_array().unwrap().len(), 2);
    let db = Connection::open(reopened.state().join("state/timing.sqlite")).unwrap();
    assert_eq!(
        db.query_row("SELECT COUNT(*) FROM charges", [], |r| r.get::<_, u64>(0))
            .unwrap(),
        2
    );
}
