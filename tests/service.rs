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
            .env("PI_CODING_AGENT_DIR", dir.path().join("pi"))
            .env("DSH_HOME", dir.path().join("dsh"))
            .env("CLAUDE_CONFIG_DIR", dir.path().join("claude"))
            .env("AGY_HOME", dir.path().join("agy"))
            .env("CODEX_DESK_AGY_BIN", dir.path().join("missing-agy"))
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
    let html = page.text().unwrap();
    assert!(html.contains("id=\"periods\""));
    assert!(html.contains("id=\"checkUpdate\""));
    assert_eq!(data["version"], env!("CARGO_PKG_VERSION"));
    for req in [
        c.get(f.url("/api/update/check")),
        c.post(f.url("/api/update/check?mode=pi")),
    ] {
        assert_eq!(req.send().unwrap().status(), 403);
    }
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
            # The quota meter may be first in Z order. Match both class and
            # PID so the test never closes a different dashboard.
            Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class DeskWindow {
    [DllImport("user32.dll", CharSet=CharSet.Unicode)]
    public static extern IntPtr FindWindowEx(IntPtr parent, IntPtr after, string name, string title);
    [DllImport("user32.dll")]
    public static extern uint GetWindowThreadProcessId(IntPtr window, out uint pid);
    [DllImport("user32.dll")]
    public static extern bool PostMessage(IntPtr window, uint msg, IntPtr w, IntPtr l);
}
'@
            $zero = [IntPtr]::Zero
            for ($n = 0; $n -lt 150; $n++) {
                $h = $zero
                while (($h = [DeskWindow]::FindWindowEx($zero,$h,'CodexUsageDeskWindow','Codex Usage Desk')) -ne $zero) {
                    [uint32]$owner = 0
                    [void][DeskWindow]::GetWindowThreadProcessId($h,[ref]$owner)
                    if ($owner -ne [uint32]$env:DESK_TEST_PID -or -not (Test-Path -LiteralPath $env:DESK_TEST_PROFILE)) { continue }
                    if ($env:DESK_TEST_CLOSE -eq 'true' -and -not [DeskWindow]::PostMessage($h,16,$zero,$zero)) { exit 2 }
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

#[test]
fn weekly_readonly_command_and_dashboard_are_isolated() {
    let dir = tempfile::tempdir().unwrap();
    let logs = dir.path().join("home/sessions");
    fs::create_dir_all(&logs).unwrap();
    let t = chrono::Utc::now().timestamp_millis() - 60000;
    let data=[
        json!({"timestamp":t,"type":"session_meta","payload":{"id":"t1","creator_account_id":"DO-NOT-EXPORT","base_instructions":"DO-NOT-EXPORT"}}),
        json!({"timestamp":t+10,"type":"token_usage_record","payload":{"thread_id":"t1","response_id":"r1","model":"gpt-6.3-astra","service_tier":"default","usage":{"input_tokens":1000000,"cached_input_tokens":500000,"output_tokens":1000}}}),
        json!({"timestamp":t+12,"type":"event_msg","payload":{"type":"token_count","rate_limits":{"limit_id":"codex","plan_type":"plus","primary":{"window_minutes":10080,"used_percent":4,"resets_at":(t+604800000)/1000}}}})
    ].map(|v|v.to_string()).join("\n")+"\n";
    let path = logs.join("weekly.jsonl");
    fs::write(&path, &data).unwrap();
    let result = Command::new(env!("CARGO_BIN_EXE_codex-usage-desk"))
        .args(["--local-codex", "--dump-live-summary"])
        .env("CODEX_HOME", dir.path().join("home"))
        .env("CODEX_DESK_STATE", dir.path().join("state"))
        .output()
        .unwrap();
    assert!(result.status.success());
    let v: Value = serde_json::from_slice(&result.stdout).unwrap();
    assert_eq!(v["current"]["credits"], 106.);
    assert!(v["current"]["full"].is_null());
    assert!(!v.to_string().contains("DO-NOT-EXPORT"));
    assert_eq!(fs::read_to_string(&path).unwrap(), data);
    assert!(!dir.path().join("state").exists());
    let f = Fixture::new();
    fs::write(f.log("weekly.jsonl"), data).unwrap();
    let base = "/api/quota/weekly";
    let v = f.until(|_| true);
    let call = |path: &str| {
        f.client
            .post(f.url(path))
            .header("x-desk-token", v["nonce"].as_str().unwrap())
            .send()
            .unwrap()
    };
    assert_eq!(f.client.get(f.url(base)).send().unwrap().status(), 403);
    assert_eq!(f.client.post(f.url(base)).send().unwrap().status(), 403);
    assert_eq!(call("/api/quota/weekly?mode=agy").status(), 403);
    assert_eq!(call("/api/quota/weekly?from=12&to=11").status(), 400);
    let begin = Instant::now();
    loop {
        let status: Value = serde_json::from_slice(&call(base).bytes().unwrap()).unwrap();
        if status["running"] == false {
            assert_eq!(status["result"]["current"]["credits"], 106.);
            assert!(!status.to_string().contains("DO-NOT-EXPORT"));
            break;
        }
        assert!(begin.elapsed() < Duration::from_secs(8));
        thread::sleep(Duration::from_millis(80));
    }
}

#[test]
fn antigravity_deduplicates_mirrors_groups_children_and_isolates_quota() {
    let f = Fixture::new();
    let t = chrono::Utc::now().timestamp_millis() - 10_000;
    let transcript = |name: &str, step: u64, output: u64| {
        json!({"step_index":step,
        "created_at":t,"status":"DONE","source":"MODEL","type":"PLANNER_RESPONSE",
        "model":name,"input_tokens":3,"cache_read_tokens":15,"output_tokens":output,
        "thinking":"PRIVATE","content":"PRIVATE"})
        .to_string()
            + "\n"
    };
    for client in ["antigravity", "antigravity-cli"] {
        let root = f
            .state()
            .join("agy")
            .join(client)
            .join("brain/main/.system_generated");
        fs::create_dir_all(root.join("logs")).unwrap();
        fs::create_dir_all(root.join("subagents")).unwrap();
        fs::write(
            root.join("subagents/child.json"),
            r#"{"conversationId":"child","private":"PRIVATE"}"#,
        )
        .unwrap();
        let body = transcript("gemini-example", 0, 2);
        fs::write(root.join("logs/transcript.jsonl"), &body).unwrap();
        fs::write(root.join("logs/transcript_full.jsonl"), &body).unwrap();
        fs::write(root.join("logs/other.jsonl"), transcript("wrong", 1, 500)).unwrap();
    }
    let child = f
        .state()
        .join("agy/antigravity-cli/brain/child/.system_generated/logs");
    fs::create_dir_all(&child).unwrap();
    fs::write(
        child.join("transcript_full.jsonl"),
        transcript("gemini-example", 0, 4).trim_end(),
    )
    .unwrap();
    let data = |url: &str| -> Value {
        let resp = f.client.get(f.url(url)).send().unwrap();
        assert!(resp.status().is_success());
        serde_json::from_slice(&resp.bytes().unwrap()).unwrap()
    };
    let root = data("/api/data");
    let post = |url: &str| {
        f.client
            .post(f.url(url))
            .header("x-desk-token", root["nonce"].as_str().unwrap())
            .send()
            .unwrap()
    };
    assert!(
        post("/api/quota/interval?mode=agy&minutes=0")
            .status()
            .is_success()
    );
    assert_eq!(post("/api/reset-credits/refresh?mode=agy").status(), 403);
    assert_eq!(post("/api/agy/usage?mode=pi").status(), 403);
    assert!(
        f.client
            .post(f.url("/api/agy/usage?mode=agy"))
            .send()
            .unwrap()
            .status()
            == 403
    );
    let wait = |wanted: u64| {
        let start = Instant::now();
        loop {
            let v = data("/api/data?mode=agy&days=90&periods=all");
            if v["history"]["total"]["tokens"] == wanted {
                break v;
            }
            assert!(start.elapsed() < Duration::from_secs(12));
            thread::sleep(Duration::from_millis(150));
        }
    };
    let v = wait(42);
    assert_eq!(v["collector"]["records"], 2);
    assert_eq!(v["history"]["total"]["cached"], 30);
    assert!(v["versionedCost"]["amount"].is_null());
    assert!(v["recent"][0]["stream"].is_null());
    assert!(!v.to_string().contains("PRIVATE"));
    assert_eq!(
        data("/api/sessions?mode=agy&days=90&scope=conversation")["total"],
        1
    );
    assert_eq!(
        data("/api/sessions?mode=agy&days=90&scope=agent")["total"],
        2
    );
    let mut pipe = Command::new(env!("CARGO_BIN_EXE_codex-usage-desk"))
        .args(["--statusline", "agy"])
        .env("CODEX_DESK_STATE", f.state().join("state"))
        .env("AGY_HOME", f.state().join("agy"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    writeln!(
        pipe.stdin.take().unwrap(),
        "{}",
        json!({"private":"PRIVATE","context_window":{"used_percentage":78},
        "quota":{"gemini-5h":{"remaining_fraction":0.28,"reset_in_seconds":3600}}})
    )
    .unwrap();
    let status = pipe.wait_with_output().unwrap();
    assert!(status.status.success());
    assert!(String::from_utf8_lossy(&status.stdout).contains("5h 28%"));
    assert!(
        !fs::read_to_string(f.state().join("state/agents/agy/quota.json"))
            .unwrap()
            .contains("PRIVATE")
    );
    fs::write(
        child.join("transcript_full.jsonl"),
        transcript("gemini-example", 0, 4) + &transcript("gemini-example", 1, 10),
    )
    .unwrap();
    assert!(post("/api/refresh?mode=agy").status().is_success());
    let v = wait(70);
    assert_eq!(v["quota"]["limitId"], "agy.gemini");
    assert_eq!(v["quota"]["primary"]["usedPercent"], 72.);
    assert_eq!(v["resetCredits"]["refresh"]["minutes"], 0);
    assert_eq!(data("/api/data")["resetCredits"]["refresh"]["minutes"], 5);
    assert!(data("/api/data")["quota"].is_null());
    assert!(data("/api/data")["recent"].as_array().unwrap().is_empty());
}

#[test]
fn switching_agents_isolates_ledgers_sessions_quotas_and_account_actions() {
    let mut f = Fixture::new();
    let t = chrono::Utc::now().timestamp_millis() - 60000;
    let data = |f: &Fixture, url: &str| -> Value {
        let response = f.client.get(f.url(url)).send().unwrap();
        assert!(response.status().is_success());
        serde_json::from_slice(&response.bytes().unwrap()).unwrap()
    };
    let line = |v: Value| v.to_string() + "\n";
    let header = line(json!({"type":"session","id":"same","cwd":"C:/PRIVATE/folder"}));
    let pi = header.clone()
        + &line(json!({"type":"message","id":"a","timestamp":t,
        "message":{"role":"assistant","model":"pi-model","responseId":"shared","durationMs":1000,"content":"PRIVATE",
            "usage":{"input":11,"cacheRead":3,"cacheWrite":2,"output":4,"reasoning":1,"cost":{"total":0.125}}}}));
    let dsh = header
        + &line(json!({"type":"step/start","data":{"turn":1,"step":1},"time":t-3000}))
        + &line(
            json!({"type":"assistant/message","time":t,"data":{"turn":1,"step":1,
            "message":{"id":"shared","source":{"model":"dsh-model"},"content":"PRIVATE"},"stream":[{"time":t-2000}],
            "usage":{"inputTokens":12,"cacheReadTokens":8,"cacheWriteTokens":2,"outputTokens":10,"totalTokens":32}}}),
        );
    let claude = |n| {
        line(
            json!({"type":"assistant","sessionId":"same","requestId":"req","timestamp":t,
        "message":{"role":"assistant","model":"claude-model","id":"shared","content":"PRIVATE",
        "usage":{"input_tokens":10,"cache_read_input_tokens":2,"cache_creation_input_tokens":3,"output_tokens":n}}}),
        )
    };
    for dir in [
        "pi/sessions/project",
        "dsh/sessions/dir/thread",
        "claude/projects/project",
    ] {
        fs::create_dir_all(f.state().join(dir)).unwrap();
    }
    fs::write(
        f.state().join("pi/sessions/project/task.jsonl"),
        pi.clone() + &pi,
    )
    .unwrap();
    fs::write(
        f.state()
            .join("dsh/sessions/dir/thread/session.v4.jsonl.zstd"),
        zstd::encode_all(dsh.as_bytes(), 1).unwrap(),
    )
    .unwrap();
    fs::write(
        f.state().join("claude/projects/project/thread.jsonl"),
        claude(1) + &claude(9) + &claude(9),
    )
    .unwrap();
    let mut status = Command::new(env!("CARGO_BIN_EXE_codex-usage-desk"));
    status
        .args(["--statusline", "claude"])
        .env("CODEX_DESK_STATE", f.state().join("state"))
        .env("CLAUDE_CONFIG_DIR", f.state().join("claude"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped());
    let mut pipe = status.spawn().unwrap();
    writeln!(
        pipe.stdin.take().unwrap(),
        "{}",
        json!({"session_id":"PRIVATE","rate_limits":{
        "five_hour":{"used_percentage":100,"resets_at":t/1000+1200},
        "seven_day":{"used_percentage":30,"resets_at":t/1000+4000}}})
    )
    .unwrap();
    let result = pipe.wait_with_output().unwrap();
    assert!(result.status.success());
    assert!(String::from_utf8_lossy(&result.stdout).contains("5h 0%"));
    let snapshot = fs::read_to_string(f.state().join("state/agents/claude/quota.json")).unwrap();
    assert!(!snapshot.contains("PRIVATE"));
    let root = data(&f, "/api/data");
    assert_eq!(root["mode"], "codex");
    assert_eq!(root["recent"], json!([]));
    for (mode, tokens) in [("pi", 20), ("dsh", 32), ("claude", 24)] {
        let start = Instant::now();
        let v = loop {
            let v = data(&f, &format!("/api/data?mode={mode}&days=90&periods=all"));
            if v["collector"]["sourceReady"] == true {
                break v;
            }
            assert!(start.elapsed() < Duration::from_secs(10));
            thread::sleep(Duration::from_millis(100));
        };
        assert_eq!(v["mode"], mode);
        assert_eq!(v["recent"].as_array().unwrap().len(), 1);
        assert!(!v.to_string().contains("PRIVATE"));
        assert_eq!(v["history"]["total"]["tokens"], tokens);
        let h = &v["history"];
        assert_eq!(h["total"]["written"], h["models"][0]["written"]);
        assert_eq!(h["total"]["cached"], h["models"][0]["cached"]);
        assert_eq!(h["total"]["written"], if mode == "claude" { 3 } else { 2 });
        assert_eq!(v["recent"][0]["model"], format!("{mode}-model"));
        if mode == "pi" {
            assert_eq!(v["versionedCost"]["amount"], 0.125);
            assert!(v["recent"][0]["stream"].is_null());
            assert_eq!(v["recent"][0]["duration"], 1000);
        } else {
            assert!(v["versionedCost"]["amount"].is_null());
        }
        if mode == "dsh" {
            assert_eq!(v["recent"][0]["duration"], 3000);
            assert_eq!(v["recent"][0]["stream"], 2000);
        }
        if mode == "claude" {
            assert_eq!(v["quota"]["primary"]["usedPercent"], 100.);
            assert_eq!(v["quota"]["secondary"]["minutes"], 10080.);
        } else {
            assert!(v["quota"].is_null());
        }
        let list = data(&f, &format!("/api/sessions?mode={mode}&days=90"));
        assert_eq!(list["records"], 1);
        assert_eq!(list["rows"][0]["tokens"], tokens);
        let detail = data(
            &f,
            &format!("/api/sessions/detail?mode={mode}&days=90&id=same"),
        );
        assert_eq!(detail["session"]["tokens"], tokens);
        for action in ["reset-credits/refresh", "pricing/check"] {
            assert_eq!(
                f.client
                    .post(f.url(&format!("/api/{action}?mode={mode}")))
                    .header("x-desk-token", v["nonce"].as_str().unwrap())
                    .send()
                    .unwrap()
                    .status(),
                403
            );
        }
    }
    assert_eq!(
        f.client
            .get(f.url("/api/data?mode=../bad"))
            .send()
            .unwrap()
            .status(),
        400
    );
    assert_eq!(data(&f, "/api/data")["recent"], json!([]));
    for pause in [true, false] {
        assert!(
            f.client
                .post(f.url(&format!("/api/pause?value={pause}&mode=pi")))
                .header("x-desk-token", root["nonce"].as_str().unwrap())
                .send()
                .unwrap()
                .status()
                .is_success()
        );
        assert_eq!(data(&f, "/api/data?mode=pi")["collector"]["paused"], pause);
        assert_eq!(data(&f, "/api/data?mode=dsh")["collector"]["paused"], false);
        assert_eq!(data(&f, "/api/data")["collector"]["paused"], false);
    }
    f.stop();
    for mode in ["pi", "dsh", "claude"] {
        let db = Connection::open(
            f.state()
                .join("state/agents")
                .join(mode)
                .join("timing.sqlite"),
        )
        .unwrap();
        let count: i64 = db
            .query_row("SELECT COUNT(*) FROM responses", [], |r| r.get(0))
            .unwrap();
        assert_eq!(count, 1);
        let leaked: i64 = db
            .query_row(
                "SELECT COUNT(*) FROM files WHERE state LIKE '%PRIVATE%' OR path LIKE '%PRIVATE%'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(leaked, 0);
    }
}

#[test]
fn quota_interval_is_protected_persistent_and_codex_only() {
    let mut f = Fixture::new();
    let v = f.until(|v| v["resetCredits"]["refresh"]["minutes"] == 5);
    let token = v["nonce"].as_str().unwrap();
    let post = |query: &str, nonce: &str| {
        f.client
            .post(f.url(&format!("/api/quota/interval?{query}")))
            .header("x-desk-token", nonce)
            .send()
            .unwrap()
    };
    assert_eq!(post("minutes=3", "wrong").status(), 403);
    assert_eq!(
        f.client
            .get(f.url("/api/quota/interval?minutes=3"))
            .send()
            .unwrap()
            .status(),
        403
    );
    for mode in ["pi", "dsh", "claude"] {
        assert_eq!(post(&format!("minutes=3&mode={mode}"), token).status(), 403);
    }
    for input in ["", "minutes=2", "minutes=-1", "minutes=0.5", "minutes=31"] {
        assert_eq!(post(input, token).status(), 400);
    }
    assert!(!f.state().join("state/quota-refresh.json").exists());
    for n in [1, 3, 5, 10, 30, 0] {
        let r = post(&format!("minutes={n}"), token);
        assert!(r.status().is_success());
        let b: Value = serde_json::from_slice(&r.bytes().unwrap()).unwrap();
        assert_eq!(b["resetCredits"]["refresh"]["minutes"], n);
        assert_eq!(b["resetCredits"]["refresh"]["nextAt"].is_null(), n == 0);
    }
    let no_auto = f.until(|d| d["resetCredits"]["refresh"]["minutes"] == 0);
    assert!(no_auto["resetCredits"]["refresh"]["nextAt"].is_null());
    assert!(post("minutes=0", token).status().is_success());
    let saved: Value =
        serde_json::from_slice(&fs::read(f.state().join("state/quota-refresh.json")).unwrap())
            .unwrap();
    assert_eq!(saved, json!({"version":1,"minutes":0}));
    let manual = f
        .client
        .post(f.url("/api/reset-credits/refresh"))
        .header("x-desk-token", token)
        .send()
        .unwrap();
    assert!(manual.status().is_success());
    let failed = f.until(|d| d["resetCredits"]["error"] == "client_missing");
    assert!(failed["resetCredits"]["refresh"]["nextAt"].is_null());
    f.stop();
    let dir = std::mem::replace(&mut f.dir, tempfile::tempdir().unwrap());
    let mut restarted = Fixture::start(dir);
    let restored = restarted.until(|_| true);
    assert_eq!(restored["resetCredits"]["refresh"]["minutes"], 0);
    restarted.stop();
}
