#![forbid(unsafe_code)]
#![cfg_attr(windows, windows_subsystem = "windows")]
mod agents;
mod agy;
mod collector;
mod db;
#[cfg(windows)]
mod desktop;
mod forecast;
mod model;
mod parser;
mod pricing;
mod quota;
mod refresh;
mod repair;
mod runtime;
mod sessions;
#[cfg(windows)]
mod taskbar;
#[cfg(test)]
mod tests;
mod update;
mod weekly;

use agents::{Mode, Sources};
use anyhow::{Context, Result, ensure};
use axum::{
    Json, Router,
    body::{Body, Bytes},
    extract::{Query, State},
    http::{HeaderMap, Method, StatusCode, Uri, header},
    response::{IntoResponse, Response},
};
use model::{Config, now, overview, text, valid_id};
use pricing::Prices;
use runtime::{Credits, History};
use serde_json::{Value, json};
use sessions::{Params, Sessions};
use std::{
    env, fs,
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex, RwLock,
        atomic::{AtomicBool, AtomicI64, Ordering},
    },
    time::Duration,
};
use sysinfo::{ProcessRefreshKind, ProcessesToUpdate, System};
use tokio::{net::TcpListener, sync::Semaphore};
use uuid::Uuid;

const VERSION: &str = env!("CARGO_PKG_VERSION");
struct App {
    mode: Mode,
    sources: Sources,
    rescan: AtomicBool,
    cfg: Config,
    nonce: String,
    instance: String,
    paused: AtomicBool,
    closing: AtomicBool,
    visible: AtomicI64,
    failed: AtomicBool,
    snapshot: RwLock<Arc<collector::Snapshot>>,
    history: Mutex<History>,
    credits: Mutex<Credits>,
    weekly: weekly::Cache,
    prices: Arc<Mutex<Prices>>,
    sessions: Mutex<Sessions>,
    permits: Arc<Semaphore>,
    resources: Mutex<Value>,
}
impl App {
    fn new(cfg: Config, mode: Mode, nonce: String) -> Self {
        Self {
            instance: Uuid::new_v4().to_string(),
            nonce,
            mode,
            sources: Sources::default(),
            rescan: AtomicBool::new(false),
            history: Mutex::new(History::load(&cfg.state)),
            credits: Mutex::new(Credits::load(&cfg.state)),
            weekly: weekly::Cache::default(),
            prices: Arc::new(Mutex::new(Prices::load(&cfg.state))),
            sessions: Mutex::new(Sessions::default()),
            paused: AtomicBool::new(false),
            closing: AtomicBool::new(false),
            failed: AtomicBool::new(false),
            visible: AtomicI64::new(0),
            snapshot: RwLock::new(Arc::new(collector::Snapshot::default())),
            permits: Arc::new(Semaphore::new(4)),
            resources: Mutex::new(json!({"cpu":0,"memoryMb":0})),
            cfg,
        }
    }

    fn view(&self) -> Arc<collector::Snapshot> {
        self.snapshot.read().unwrap().clone()
    }
    fn data(&self, p: &Params) -> Value {
        let ts = now();
        self.visible.store(ts, Ordering::Relaxed);
        let view = self.view();
        let days = sessions::period(p).unwrap_or(1);
        let window = p
            .get("window")
            .and_then(|n| n.parse().ok())
            .filter(|n| matches!(n, 60 | 300 | 900))
            .unwrap_or(300);
        let mut stats = view.stats.clone();
        if !stats.is_object() {
            stats = json!({"backlog":0,"discovered":false,"sourceReady":false});
        }
        stats["paused"] = json!(self.paused.load(Ordering::Relaxed));
        if self.failed.load(Ordering::Relaxed) {
            stats["error"] = json!("采集进程已停止，请重启面板。");
        }
        let mut data = {
            let h = self.history.lock().unwrap();
            let native = self.mode != Mode::Codex;
            let summary = if native { &view.summary } else { &h.snapshot };
            let incomplete = (!view.ready && summary["sourceVersion"] != 3)
                || stats["failedFiles"].as_u64().unwrap_or_default() > 0
                || stats["unresolvedParents"].as_u64().unwrap_or_default() > 0;
            let range = |n| overview(summary, &view.costs, n, ts, incomplete, view.pending);
            let mut out = range(days);
            if p.get("periods").is_some_and(|s| s == "all") {
                out["otherPeriods"] = Value::Array(
                    [1, 7, 30, 90]
                        .into_iter()
                        .filter(|&n| n != 90 || native)
                        .filter(|&n| n != days)
                        .map(range)
                        .collect(),
                );
            }
            out["historyStatus"] = if native {
                json!({"capturedAt":summary["capturedAt"],"running":self.rescan.load(Ordering::Relaxed),"pending":false,"preparing":summary.is_null()})
            } else {
                h.status(view.ready, view.last_changed, ts)
            };
            out
        };
        data["mode"] = json!(self.mode);
        data["version"] = json!(VERSION);
        data["now"] = json!(ts);
        data["hourly"] = view.hourly.clone();
        data["nonce"] = json!(self.nonce);
        data["pricing"] = if self.mode == Mode::Codex {
            self.prices.lock().unwrap().status()
        } else {
            Value::Null
        };
        {
            let c = self.credits.lock().unwrap();
            data["resetCredits"] = c.status();
            data["quotaStatus"] = quota::display(&view.quota, &c.windows);
            view.forecast
                .attach(&mut data["quotaStatus"], &c.forecast, ts);
            if self.mode == Mode::Codex
                && let Some(buckets) = data["quotaStatus"]["buckets"].as_array_mut()
            {
                for bucket in buckets.iter_mut().filter(|b| b["limitId"] == "codex") {
                    for slot in ["primary", "secondary"] {
                        let window = &mut bucket[slot];
                        if window["minutes"].as_f64() == Some(10080.)
                            && let Some(value) = self.weekly.hint(window, ts, false)
                        {
                            window["remainingCredits"] = json!(value);
                        }
                    }
                }
            }
            data["quota"] = data["quotaStatus"]["buckets"][0].clone();
        }
        data["live"] = model::speed(&view.live, ts, window);
        data["recent"] = json!(view.recent);
        data["collector"] = stats;
        data["resources"] = self.resources.lock().unwrap().clone();
        data
    }
}

fn failure(code: &str) -> Response {
    let (status, code) = match code {
        "invalid_query" => (400, code),
        "not_found" => (404, code),
        "expired" => (409, code),
        "busy" => (429, code),
        "forbidden" => (403, code),
        "method_not_allowed" => (405, code),
        "query_budget" | "detail_too_large" => (503, code),
        _ => (503, "unavailable"),
    };
    (
        StatusCode::from_u16(status).unwrap(),
        Json(json!({"error":code})),
    )
        .into_response()
}

async fn query(app: Arc<App>, path: &str, p: Params) -> Response {
    let Ok(permit) = app.permits.clone().try_acquire_owned() else {
        return failure("busy");
    };
    app.visible.store(now(), Ordering::Relaxed);
    let quota_query = path == "/api/quota/history";
    let detail = path == "/api/sessions/detail";
    let job = tokio::task::spawn_blocking(move || -> Result<Value> {
        let _permit = permit;
        let snapshot = app.view();
        if quota_query {
            let bucket = p.get("bucket").map_or("codex", String::as_str);
            let days = if p.contains_key("days") {
                sessions::period(&p)?
            } else {
                7
            };
            ensure!(valid_id(bucket, 120), "invalid_query");
            ensure!(snapshot.quota["error"].is_null(), "unavailable");
            return quota::history(&db::readonly(&app.cfg.db())?, &snapshot.quota, bucket, days);
        }
        let versions = app.prices.lock().unwrap().versions.clone();
        let mut v = app.sessions.lock().unwrap().query(
            &app.cfg,
            &p,
            detail,
            &snapshot.agents,
            &snapshot.limits,
            &versions,
        )?;
        let c = &snapshot.stats;
        v["source"] = json!({"indexedResponsesOnly":true,"preparing":c["discovered"]!=true,"backlog":c["backlog"],
            "failedFiles":c["failedFiles"],"unresolvedParents":c["unresolvedParents"]});
        Ok(v)
    });
    match tokio::time::timeout(Duration::from_secs(10), job).await {
        Ok(Ok(Ok(value))) => Json(value).into_response(),
        Ok(Ok(Err(e))) => failure(&e.to_string()),
        Err(_) => failure("query_budget"),
        _ => failure("unavailable"),
    }
}

async fn dispatch(
    app: Arc<App>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    p: Params,
) -> Response {
    let port = app.cfg.port;
    let local = |h: &str| h == format!("127.0.0.1:{port}") || h == format!("localhost:{port}");
    let host = headers
        .get(header::HOST)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let origin = headers
        .get(header::ORIGIN)
        .map(|v| v.to_str().unwrap_or(""));
    if !local(host) || origin.is_some_and(|s| !s.strip_prefix("http://").is_some_and(local)) {
        return failure("forbidden");
    }
    let path = uri.path();
    if method == Method::POST
        && headers.get("x-desk-token").and_then(|v| v.to_str().ok()) != Some(&app.nonce)
    {
        return failure("forbidden");
    }
    let Some(mode) = Mode::parse(p.get("mode").map_or("codex", String::as_str)) else {
        return failure("invalid_query");
    };
    if path == "/api/update/check" {
        if method != Method::POST {
            return failure("forbidden");
        }
        return match update::check().await {
            Ok(release) => Json(release).into_response(),
            Err(reason) => (
                StatusCode::SERVICE_UNAVAILABLE,
                Json(json!({"error":reason})),
            )
                .into_response(),
        };
    }
    if method == Method::GET && path == "/api/data" && p.get("periods").is_some_and(|v| v == "all")
    {
        app.credits.lock().unwrap().refresh.browser(mode, now());
    }
    let app = if mode != Mode::Codex && path.starts_with("/api/") {
        let agy_quota =
            mode == Mode::Agy && matches!(path, "/api/agy/usage" | "/api/quota/interval");
        if !agy_quota
            && !matches!(
                path,
                "/api/data"
                    | "/api/pause"
                    | "/api/refresh"
                    | "/api/sessions"
                    | "/api/sessions/detail"
                    | "/api/quota/history"
            )
        {
            return failure("forbidden");
        }
        let Ok(selected) = app.sources.get(&app, mode) else {
            return failure("unavailable");
        };
        selected.visible.store(now(), Ordering::Relaxed);
        *selected.resources.lock().unwrap() = app.resources.lock().unwrap().clone();
        selected
    } else {
        app
    };
    if method == Method::POST {
        return match path {
            "/api/quota/weekly" if mode == Mode::Codex => {
                let update = match (p.get("from"), p.get("to"), p.get("clear")) {
                    (None, None, None) => None,
                    (None, None, Some(s)) if s == "1" => Some(Vec::new()),
                    (Some(a), Some(b), None) => {
                        match weekly::interval(a.parse().unwrap_or(0), b.parse().unwrap_or(0)) {
                            Ok(v) => Some(v),
                            Err(_) => return failure("invalid_query"),
                        }
                    }
                    _ => return failure("invalid_query"),
                };
                weekly::Cache::request(&app, update, p.get("refresh").is_some_and(|v| v == "1"));
                Json(app.weekly.snapshot()).into_response()
            }
            "/api/refresh" if mode != Mode::Codex => {
                app.rescan.store(true, Ordering::Relaxed);
                Json(json!({"started":true})).into_response()
            }
            "/api/refresh" => (
                StatusCode::ACCEPTED,
                Json(json!({"started":History::schedule(&app,true)})),
            )
                .into_response(),
            "/api/pause" => {
                let pause = p.get("value").is_some_and(|v| v == "true");
                app.paused.store(pause, Ordering::Relaxed);
                if !pause {
                    app.rescan.store(true, Ordering::Relaxed);
                }
                Json(json!({"paused":pause})).into_response()
            }
            "/api/pricing/check" => (
                StatusCode::ACCEPTED,
                Json(json!({"started":Prices::start(&app.prices,&app.cfg.state,true)})),
            )
                .into_response(),
            "/api/quota/interval" => {
                let Some(minutes) = p
                    .get("minutes")
                    .and_then(|n| n.parse::<u32>().ok())
                    .filter(|&n| refresh::valid(n))
                else {
                    return failure("invalid_query");
                };
                let mut credits = app.credits.lock().unwrap();
                if credits.refresh.set(&app.cfg.state, minutes).is_err() {
                    return failure("unavailable");
                }
                Json(json!({"resetCredits":credits.status()})).into_response()
            }
            "/api/reset-credits/refresh" | "/api/agy/usage"
                if (path == "/api/agy/usage") == (mode == Mode::Agy) =>
            {
                let job = Credits::start(app.clone(), true);
                let started = job.is_some();
                if let Some(job) = job {
                    let _ = job.await;
                }
                let status = if started {
                    StatusCode::OK
                } else {
                    StatusCode::ACCEPTED
                };
                (status,Json(json!({"started":started,"resetCredits":app.credits.lock().unwrap().status()}))).into_response()
            }
            _ => failure("not_found"),
        };
    }
    if method != Method::GET && method != Method::HEAD {
        return failure("method_not_allowed");
    }
    match path{
        "/api/health"=>Json(json!({"app":"codex-usage-desk","ok":!app.failed.load(Ordering::Relaxed),"version":VERSION,
            "pid":std::process::id(),"instanceId":app.instance})).into_response(),
        "/api/data"=>Json(app.data(&p)).into_response(),
        "/api/pricing/version"=>{
            let Some(id)=p.get("id")else{return failure("not_found")};
            let prices=app.prices.lock().unwrap();
            if let Some(version)=prices.versions.iter().find(|v|text(&v["id"])==id){Json(version.as_ref()).into_response()}else{failure("not_found")}
        }
        "/api/sessions"|"/api/sessions/detail"|"/api/quota/history"=>query(app,path,p).await,
        "/api/refresh"|"/api/pricing/check"|"/api/reset-credits/refresh"|"/api/quota/interval"|"/api/agy/usage"|"/api/pause"|"/api/quota/weekly"=>failure("forbidden"),
        _=>asset(path,&headers,method==Method::HEAD),
    }
}

fn asset(path: &str, headers: &HeaderMap, head: bool) -> Response {
    macro_rules! files{
        ($($name:literal),*)=>{match path{
            "/"=>include_bytes!("../public/index.html").as_slice(),
            "/readme"=>include_bytes!("../README.md").as_slice(),
            "/readme.zh"=>include_bytes!("../README.zh-CN.md").as_slice(),
            $(concat!("/",$name)=>include_bytes!(concat!("../public/",$name)).as_slice(),)*
            _=>return failure("not_found")
        }};
    }
    let data = files!(
        "app.js",
        "modes.js",
        "series.js",
        "styles.css",
        "icon.svg",
        "logo.svg",
        "i18n.js",
        "locales/en.js",
        "appearance.js",
        "appearance.css",
        "navigation.js",
        "requests.js",
        "sessions.js",
        "sessions.css",
        "quota.js",
        "weekly.js",
        "weekly.css",
        "forecast.js",
        "projection.js",
        "meter.js",
        "meter.css",
        "meter-settings.js",
        "updates.js",
        "quota.css",
        "reset-credits.js",
        "meaning.js",
        "clarity.css",
        "assets/moonlit.png",
        "assets/cloudsea.png"
    );
    let mime = match path.rsplit('.').next() {
        Some("js") => "text/javascript; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("png") => "image/png",
        Some("svg") => "image/svg+xml",
        _ if path == "/" => "text/html; charset=utf-8",
        _ => "text/plain; charset=utf-8",
    };
    let mut reply = Response::builder().header(header::CONTENT_TYPE, mime);
    if mime == "image/png" {
        let tag = format!("\"{VERSION}-{}\"", data.len());
        reply = reply
            .header(header::CACHE_CONTROL, "private, max-age=86400")
            .header(header::ETAG, &tag);
        if headers
            .get(header::IF_NONE_MATCH)
            .is_some_and(|v| v == tag.as_str())
        {
            return reply.status(304).body(Body::empty()).unwrap();
        }
    } else {
        reply = reply.header(header::CACHE_CONTROL, "no-cache");
    }
    reply
        .header(header::CONTENT_LENGTH, data.len())
        .body(if head {
            Body::empty()
        } else {
            Body::from(Bytes::from_static(data))
        })
        .unwrap()
}
async fn route(
    State(app): State<Arc<App>>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Query(p): Query<Params>,
) -> Response {
    let mut response = dispatch(app, method, uri, headers, p).await;
    let h = response.headers_mut();
    if !h.contains_key(header::CACHE_CONTROL) {
        h.insert(header::CACHE_CONTROL, "no-store".parse().unwrap());
    }
    h.insert(header::X_CONTENT_TYPE_OPTIONS, "nosniff".parse().unwrap());
    h.insert(header::REFERRER_POLICY, "no-referrer".parse().unwrap());
    h.insert(header::CONTENT_SECURITY_POLICY,"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'".parse().unwrap());
    response
}
fn configured_path(name: &str) -> Option<PathBuf> {
    env::var_os(name)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
}
fn config() -> Result<Config> {
    let exe = env::current_exe()?;
    let mut root = exe
        .parent()
        .context("executable has no directory")?
        .to_owned();
    if let Some(parent) = root
        .parent()
        .filter(|p| p.ends_with("target"))
        .and_then(Path::parent)
        && parent.join("Cargo.toml").is_file()
    {
        root = parent.to_owned();
    }
    let state = configured_path("CODEX_DESK_STATE").unwrap_or_else(|| root.join(".state"));
    let home = configured_path("CODEX_HOME")
        .or_else(|| env::home_dir().map(|d| d.join(".codex")))
        .context("no Codex home")?;
    let port = env::var("CODEX_DESK_PORT")
        .ok()
        .filter(|s| !s.is_empty())
        .as_deref()
        .unwrap_or("48765")
        .parse()?;
    ensure!(port != 0, "invalid port");
    Ok(Config {
        root,
        state,
        home,
        port,
    })
}
async fn background(app: Arc<App>) {
    let mut tick = tokio::time::interval(Duration::from_secs(2));
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let mut system = System::new();
    let pid = sysinfo::Pid::from_u32(std::process::id());
    loop {
        tick.tick().await;
        if app.closing.load(Ordering::Relaxed) {
            return;
        }
        system.refresh_processes_specifics(
            ProcessesToUpdate::Some(&[pid]),
            true,
            ProcessRefreshKind::nothing().with_cpu().with_memory(),
        );
        if let Some(p) = system.process(pid) {
            *app.resources.lock().unwrap() =
                json!({"cpu":p.cpu_usage(),"memoryMb":p.memory() as f64/1048576.0});
        }
        let selected = app.credits.lock().unwrap().refresh.active(now());
        if selected == Some(Mode::Codex)
            && !app.paused.load(Ordering::Relaxed)
            && app.weekly.watching(now())
        {
            weekly::Cache::request(&app, None, false);
        }
        if selected == Some(Mode::Agy) {
            if let Ok(agy) = app.sources.get(&app, Mode::Agy) {
                Credits::start(agy, false);
            }
        } else {
            Credits::start(app.clone(), false);
        }
        History::schedule(&app, false);
        Prices::start(&app.prices, &app.cfg.state, false);
    }
}
async fn stop(app: Arc<App>, show: bool) {
    let signal = app.cfg.state.join(format!("stop-{}", app.instance));
    #[cfg(windows)]
    let window = desktop::session(app.clone(), show);
    #[cfg(not(windows))]
    let window = std::future::pending::<()>();
    #[cfg(not(windows))]
    let _ = show;
    tokio::select! {
        Ok(())=tokio::signal::ctrl_c()=>{},
        _=window=>{},
        _=async{while !signal.exists(){tokio::time::sleep(Duration::from_millis(300)).await;}}=>{let _=fs::remove_file(signal);}
    }
    app.closing.store(true, Ordering::Relaxed);
}
#[tokio::main(flavor = "multi_thread", worker_threads = 3)]
async fn main() -> Result<()> {
    let args: Vec<_> = env::args().skip(1).collect();
    if args == ["--version"] {
        println!("Codex Usage Desk {VERSION}");
        return Ok(());
    }
    if args
        .iter()
        .any(|s| matches!(s.as_str(), "--local-codex" | "--codex-only"))
    {
        return weekly::offline(&config()?, &args);
    }
    if let [flag, name] = args.as_slice()
        && flag == "--statusline"
    {
        let mode = Mode::parse(name)
            .filter(|m| *m != Mode::Codex)
            .context("expected pi, dsh, claude or agy")?;
        return agents::statusline(&config()?, mode);
    }
    let show = cfg!(windows) && (args.is_empty() || args == ["--desktop"]);
    let repair = args == ["--repair-timing"] || args == ["--repair-timing", "--apply"];
    ensure!(
        args.is_empty() || show || args == ["--server"] || repair,
        "usage: codex-usage-desk [--desktop | --server | --version | --statusline pi|dsh|claude|agy | --repair-timing [--apply]]"
    );
    let result = run(show, repair, args.len() == 2).await;
    #[cfg(windows)]
    if show && let Err(e) = &result {
        desktop::show_error(&format!("{e:#}"));
    }
    result
}
async fn run(show: bool, repair: bool, apply: bool) -> Result<()> {
    let cfg = config()?;
    fs::create_dir_all(&cfg.state)?;
    let lock = fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(cfg.state.join("desk.lock"))?;
    if let Err(e) = fs2::FileExt::try_lock_exclusive(&lock) {
        #[cfg(windows)]
        if show && e.raw_os_error() == fs2::lock_contended_error().raw_os_error() {
            return desktop::activate(&cfg).await;
        }
        return Err(e).context("another dashboard is using this state directory");
    }
    if repair {
        println!("{}", repair::run(&cfg, apply)?);
        return Ok(());
    }
    let listener = TcpListener::bind(("127.0.0.1", cfg.port))
        .await
        .context("dashboard port is already in use")?;
    let app = Arc::new(App::new(
        cfg,
        Mode::Codex,
        Uuid::new_v4().simple().to_string(),
    ));
    let executable = env::current_exe()?;
    model::save_json(
        &app.cfg.state.join("server.json"),
        &json!({"pid":std::process::id(),"port":app.cfg.port,"executable":executable,
        "script":executable,"instanceId":app.instance,"version":VERSION}),
    )?;
    let worker = app.clone();
    let handle = std::thread::Builder::new()
        .name("usage-collector".into())
        .spawn(move || {
            if !matches!(
                std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| collector::run(&worker))),
                Ok(Ok(()))
            ) {
                worker.failed.store(true, Ordering::Relaxed);
                eprintln!("Usage collector stopped. Check the dashboard state directory.");
            }
        })?;
    tokio::spawn(background(app.clone()));
    println!(
        "Codex Usage Desk {VERSION} http://127.0.0.1:{}/",
        app.cfg.port
    );
    let router = Router::new().fallback(route).with_state(app.clone());
    let result = axum::serve(listener, router)
        .with_graceful_shutdown(stop(app.clone(), show))
        .await;
    app.closing.store(true, Ordering::Relaxed);
    app.sources.stop();
    let _ = handle.join();
    // The state lock is held until the collector has flushed its last batch.
    let _ = fs::remove_file(app.cfg.state.join("server.json"));
    let _ = fs::remove_file(app.cfg.state.join(format!("show-{}", app.instance)));
    result?;
    Ok(())
}
