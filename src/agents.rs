//! Read-only adapters for local agent logs. Only usage, clocks and sanitized
//! routing identifiers reach the index. Never treat tool output as a log.
use crate::{
    App, Config, agy, collector, db,
    model::{self, DAY, Record, Samples, day_start, digest, now, text, time, valid_id},
    quota::{self, Quota},
};
use anyhow::{Context, Result, ensure};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    env,
    fs::{self, File},
    io::{Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    sync::{Arc, Mutex, atomic::Ordering},
    thread,
    time::{Duration, Instant, UNIX_EPOCH},
};

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    #[default]
    Codex,
    Pi,
    Dsh,
    Claude,
    Agy,
}
impl Mode {
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "codex" => Some(Self::Codex),
            "pi" => Some(Self::Pi),
            "dsh" => Some(Self::Dsh),
            "claude" => Some(Self::Claude),
            "agy" => Some(Self::Agy),
            _ => None,
        }
    }
    pub fn name(self) -> &'static str {
        match self {
            Self::Codex => "codex",
            Self::Pi => "pi",
            Self::Dsh => "dsh",
            Self::Claude => "claude",
            Self::Agy => "agy",
        }
    }
    pub fn label(self) -> &'static str {
        match self {
            Self::Codex => "Codex",
            Self::Pi => "Pi",
            Self::Dsh => "DeepSeek Harness",
            Self::Claude => "Claude Code",
            Self::Agy => "Antigravity",
        }
    }
    fn config(self, base: &Config) -> Result<Config> {
        let (key, default) = match self {
            Self::Pi => ("PI_CODING_AGENT_DIR", ".pi/agent"),
            Self::Dsh => ("DSH_HOME", ".dsh"),
            Self::Claude => ("CLAUDE_CONFIG_DIR", ".claude"),
            Self::Agy => ("AGY_HOME", ".gemini"),
            Self::Codex => return Ok(base.clone()),
        };
        let home = crate::configured_path(key)
            .or_else(|| env::home_dir().map(|p| p.join(default)))
            .context("agent home unavailable")?;
        let state = base.state.join("agents").join(self.name());
        fs::create_dir_all(&state)?;
        Ok(Config {
            home,
            state,
            ..base.clone()
        })
    }
    fn logs(self, cfg: &Config) -> PathBuf {
        if self == Self::Agy {
            return cfg.home.clone();
        }
        cfg.home.join(if self == Self::Claude {
            "projects"
        } else {
            "sessions"
        })
    }
}

struct Worker {
    app: Arc<App>,
    thread: thread::JoinHandle<()>,
}
#[derive(Default)]
pub struct Sources(Mutex<HashMap<Mode, Worker>>);
impl Sources {
    pub fn get(&self, root: &Arc<App>, mode: Mode) -> Result<Arc<App>> {
        if mode == Mode::Codex {
            return Ok(root.clone());
        }
        let mut all = self.0.lock().unwrap();
        ensure!(!root.closing.load(Ordering::Relaxed), "closing");
        if let Some(worker) = all.get(&mode) {
            return Ok(worker.app.clone());
        }
        let source = Arc::new(App::new(mode.config(&root.cfg)?, mode, root.nonce.clone()));
        let child = source.clone();
        let thread = thread::Builder::new()
            .name(format!("{}-collector", mode.name()))
            .spawn(move || {
                if !matches!(
                    std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| collect(&child))),
                    Ok(Ok(()))
                ) {
                    child.failed.store(true, Ordering::Relaxed);
                }
            })?;
        all.insert(
            mode,
            Worker {
                app: source.clone(),
                thread,
            },
        );
        Ok(source)
    }
    pub fn stop(&self) {
        let mut all = self.0.lock().unwrap();
        for w in all.values() {
            w.app.closing.store(true, Ordering::Relaxed);
        }
        for (_, w) in all.drain() {
            let _ = w.thread.join();
        }
    }
}

#[derive(Default, Serialize, Deserialize)]
struct Cursor {
    thread: String,
    project: String,
    seeded: bool,
    step: Option<(i64, i64, i64)>,
    first: Option<i64>,
}
struct Reading {
    record: Record,
    cost: Option<f64>,
    parent: Option<String>,
}
fn short_id(id: &str) -> String {
    if valid_id(id, 130) {
        id.to_owned()
    } else {
        digest(id.as_bytes())[..24].to_owned()
    }
}
fn timestamp(v: &Value) -> Option<i64> {
    time(v).filter(|&t| t > 0 && t <= now() + 60_000)
}
fn basename(v: &Value) -> String {
    text(v)
        .trim_end_matches(['\\', '/'])
        .rsplit(['\\', '/'])
        .next()
        .unwrap_or("")
        .chars()
        .filter(|c| !c.is_control())
        .take(90)
        .collect()
}
fn count(v: &Value, keys: &[&str]) -> Option<u64> {
    let field = keys.iter().find_map(|key| v.get(*key));
    match field {
        None | Some(Value::Null) => Some(0),
        Some(x) => x.as_u64().filter(|n| *n <= 1_000_000_000_000),
    }
}
fn positive_ms(v: &Value) -> Option<i64> {
    v.as_i64().filter(|t| (1..=DAY).contains(t))
}
fn step(data: &Value) -> Option<(i64, i64)> {
    Some((data["turn"].as_i64()?, data["step"].as_i64()?))
}
impl Cursor {
    fn feed(&mut self, mode: Mode, row: &Value, fallback: &str) -> Option<Reading> {
        if mode == Mode::Agy {
            let (record, cost) = agy::response(row, fallback)?;
            return Some(Reading {
                record,
                cost,
                parent: None,
            });
        }
        let k = text(&row["type"]);
        let m = &row["message"];
        let d = &row["data"];
        if k == "session" && mode != Mode::Claude {
            *self = Self {
                thread: short_id(row["id"].as_str().unwrap_or(fallback)),
                project: basename(&row["cwd"]),
                seeded: mode == Mode::Dsh && row["isSeeded"] == true,
                ..Self::default()
            };
            return None;
        }
        if k == "session/end-seed" {
            self.seeded = false;
            return None;
        }
        if self.seeded {
            return None;
        }
        let mut r = Record {
            kind: "response".into(),
            tier: "unknown".into(),
            timing_version: 1,
            thread: if self.thread.is_empty() {
                fallback.to_owned()
            } else {
                self.thread.clone()
            },
            project: self.project.clone(),
            ..Record::default()
        };
        let mut parent = None;
        let (usage, id, model, amount) = match mode {
            Mode::Pi if k == "message" && m["role"] == "assistant" => {
                r.at = timestamp(&row["timestamp"]).or_else(|| timestamp(&m["timestamp"]))?;
                r.duration = positive_ms(&m["durationMs"]);
                r.stream = positive_ms(&m["streamDurationMs"]);
                let u = &m["usage"];
                (
                    u,
                    m["responseId"].as_str().or_else(|| row["id"].as_str()),
                    &m["model"],
                    u["cost"]["total"].as_f64(),
                )
            }
            Mode::Claude if k == "assistant" && m["role"] == "assistant" => {
                r.at = timestamp(&row["timestamp"])?;
                r.project = basename(&row["cwd"]);
                let main = short_id(row["sessionId"].as_str().unwrap_or(fallback));
                r.thread = main.clone();
                if let Some(agent) = row["agentId"].as_str().filter(|id| !id.is_empty()) {
                    r.thread = format!("sub-{}", &digest(format!("{main}:{agent}"))[..32]);
                    parent = Some(main);
                }
                r.duration =
                    positive_ms(&row["durationMs"]).or_else(|| positive_ms(&m["durationMs"]));
                r.stream = positive_ms(&row["streamDurationMs"]);
                (
                    &m["usage"],
                    m["id"]
                        .as_str()
                        .or_else(|| row["requestId"].as_str())
                        .or_else(|| row["uuid"].as_str()),
                    &m["model"],
                    row["costUSD"].as_f64(),
                )
            }
            Mode::Dsh => {
                let (turn, n) = step(d)?;
                let at = timestamp(row.get("time").unwrap_or(&row["time0"]))?;
                if k == "step/start" {
                    self.step = Some((turn, n, at));
                    self.first = None;
                    return None;
                }
                let start = self
                    .step
                    .filter(|&(t, s, _)| t == turn && s == n)
                    .map(|v| v.2);
                if matches!(
                    k,
                    "assistant/chunk" | "reasoning-chunks" | "text-chunks" | "tool-call-chunks"
                ) && start.is_some()
                {
                    self.first.get_or_insert(at);
                    return None;
                }
                if k != "assistant/message" {
                    return None;
                }
                r.at = at;
                r.turn = turn.to_string();
                r.duration = start.map(|s| at - s).filter(|ms| (1..=DAY).contains(ms));
                let first = d["stream"]
                    .as_array()
                    .and_then(|a| {
                        a.iter()
                            .find_map(|v| timestamp(&v["time"]).or_else(|| timestamp(&v["time0"])))
                    })
                    .or_else(|| start.and(self.first));
                r.stream = first.map(|s| at - s).filter(|ms| (1..=DAY).contains(ms));
                self.step = None;
                self.first = None;
                (
                    &d["usage"],
                    d["message"]["id"].as_str(),
                    &d["message"]["source"]["model"],
                    d["usage"]["costUSD"].as_f64(),
                )
            }
            _ => return None,
        };
        if !usage.is_object() {
            return None;
        }
        let input = count(usage, &["input", "inputTokens", "input_tokens"])?;
        r.cached = count(
            usage,
            &["cacheRead", "cacheReadTokens", "cache_read_input_tokens"],
        )?;
        let written = if mode == Mode::Claude
            && !usage["cache_creation"].is_null()
            && usage["cache_creation_input_tokens"].is_null()
        {
            count(&usage["cache_creation"], &["ephemeral_5m_input_tokens"])?
                + count(&usage["cache_creation"], &["ephemeral_1h_input_tokens"])?
        } else {
            count(
                usage,
                &[
                    "cacheWrite",
                    "cacheWriteTokens",
                    "cache_creation_input_tokens",
                ],
            )?
        };
        r.output = count(usage, &["output", "outputTokens", "output_tokens"])?;
        r.reasoning =
            count(usage, &["reasoning", "reasoningTokens", "reasoning_tokens"])?.min(r.output);
        r.written = Some(written);
        r.input = input + r.cached + written;
        r.total = r.input + r.output;
        if r.total == 0 {
            return None;
        }
        r.model = if valid_id(&text(model).replace('/', "."), 120) {
            text(model).into()
        } else {
            "unknown".into()
        };
        let serial = if let Some(id) = id.filter(|s| !s.is_empty()) {
            format!("{}:{}:{id}", mode.name(), r.thread)
        } else {
            format!(
                "{}:{}:{}:{}:{}",
                mode.name(),
                r.thread,
                r.at,
                r.turn,
                row["seq"].as_u64().unwrap_or_default()
            )
        };
        r.id = format!("{}-{}", mode.name(), &digest(serial)[..32]);
        r.requested_at = r.duration.map(|d| r.at - d);
        r.first_delay = r
            .duration
            .zip(r.stream)
            .and_then(|(d, s)| (d >= s).then_some(d - s));
        r.timing_basis = if r.duration.is_some() {
            "recorded"
        } else {
            "unknown"
        }
        .into();
        if !r.valid() {
            return None;
        }
        Some(Reading {
            record: r,
            parent,
            cost: amount.filter(|c| {
                c.is_finite()
                    && *c >= 0.
                    && (*c > 0. || usage["cost"]["totalFromProvider"] == true || mode != Mode::Pi)
            }),
        })
    }
}

// Native quota sources can publish the same two windows as a Claude status line.
// Values are percentages used. Missing windows are never inferred from tokens.
fn quota_event(mode: Mode, v: &Value, at: i64) -> Option<Value> {
    let w = |key: &str, minutes: u64| {
        let l = &v[key];
        let used = l["used_percentage"]
            .as_f64()
            .filter(|x| (0.0..=100.0).contains(x))?;
        Some(
            json!({"used_percent":used,"window_minutes":minutes,"resets_at":l["resets_at"].as_i64()}),
        )
    };
    if v["primary"].is_object() || v["secondary"].is_object() {
        return quota::event(
            &json!({"limit_id":mode.name(),"primary":v["primary"],"secondary":v["secondary"]}),
            at,
            true,
        );
    }
    quota::event(
        &json!({"limit_id":mode.name(),"primary":w("five_hour",300),"secondary":w("seven_day",10080)}),
        at,
        true,
    )
}

#[derive(Default)]
struct Counters {
    bytes: u64,
    malformed: u64,
    oversized: u64,
}
#[derive(Default, Serialize, Deserialize)]
struct Checkpoint {
    cursor: Cursor,
    length: u64,
    modified: u64,
}
fn signature(m: &fs::Metadata) -> (u64, u64) {
    (
        m.len(),
        m.modified()
            .ok()
            .and_then(|v| v.duration_since(UNIX_EPOCH).ok())
            .map_or(0, |v| v.as_nanos() as u64),
    )
}

fn save_row(db: &Connection, reading: Reading, seen: &mut HashSet<String>) -> Result<()> {
    let r = reading.record;
    if seen.insert(r.thread.clone()) {
        if let Some(parent) = reading.parent {
            db::ingest_agent(db, &json!({"id":r.thread,"parent_thread_id":parent}))?;
        } else {
            db::ingest_agent(db, &json!({"id":r.thread,"source":"cli"}))?;
        }
    }
    // A repeated Claude message may contain the final counts of an earlier
    // partial frame. Keep only the most complete version of that response.
    let added = db
        .prepare_cached(
            "INSERT INTO responses VALUES(?,?,?)
        ON CONFLICT(id) DO UPDATE SET at=excluded.at,data=excluded.data
        WHERE json_extract(excluded.data,'$.total') > json_extract(responses.data,'$.total')",
        )?
        .execute(params![r.id, r.at, serde_json::to_string(&r)?])?;
    if added > 0 {
        let cost = reading.cost;
        let charge = json!({"amount":cost,"model":r.model,"requestedAt":r.requested_at.unwrap_or(r.at),
            "reason":if cost.is_some(){"reported_cost"}else{"cost_not_recorded"},"source":"agent"});
        db.prepare_cached(
            "INSERT INTO charges VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET
            at=excluded.at,amount=excluded.amount,data=excluded.data WHERE charges.amount IS NULL",
        )?
        .execute(params![r.id, r.at, cost, charge.to_string()])?;
    }
    Ok(())
}

fn compressed(file: &Path) -> bool {
    file.extension()
        .is_some_and(|ext| ext == "zst" || ext == "zstd")
}
fn files(root: &Path, depth: u8, results: &mut Vec<(PathBuf, (u64, u64))>) -> Result<()> {
    if depth > 10 || !root.exists() {
        return Ok(());
    }
    for e in fs::read_dir(root)? {
        let e = e?;
        let kind = e.file_type()?;
        if kind.is_dir() {
            files(&e.path(), depth + 1, results)?
        } else if kind.is_file()
            && e.file_name().to_str().is_some_and(|s| {
                [".jsonl", ".jsonl.zst", ".jsonl.zstd"]
                    .iter()
                    .any(|ext| s.ends_with(ext))
            })
        {
            results.push((e.path(), signature(&e.metadata()?)));
        }
    }
    Ok(())
}

fn index_file(
    app: &App,
    db: &Connection,
    quota: &mut Quota,
    file: &Path,
    stats: &mut Counters,
    from: i64,
) -> Result<()> {
    let mut input = File::open(file)?;
    let (length, modified) = signature(&input.metadata()?);
    let key = digest(file.as_os_str().as_encoded_bytes());
    let previous: Option<(u64, String)> = db
        .query_row("SELECT offset,state FROM files WHERE path=?", [&key], |r| {
            Ok((r.get(0)?, r.get(1)?))
        })
        .optional()?;
    let (mut offset, mut cp) = previous
        .and_then(|(n, s)| serde_json::from_str::<Checkpoint>(&s).ok().map(|c| (n, c)))
        .unwrap_or_default();
    if cp.length == length && cp.modified == modified {
        return Ok(());
    }
    let packed = compressed(file);
    // Antigravity regenerates its transcript, including previously partial
    // steps. Stable conversation/step keys make replay safe.
    if packed || app.mode == Mode::Agy || length <= cp.length || offset > length {
        offset = 0;
        cp = Checkpoint::default()
    }
    let start = offset;
    input.seek(SeekFrom::Start(start))?;
    let mut reader = collector::log_reader(input.take(length - start), packed, length - start)?;
    let tx = db.unchecked_transaction()?;
    let mut seen = HashSet::new();
    let mut line = Vec::new();
    let mut events = Vec::new();
    let fallback = if app.mode == Mode::Agy {
        agy::conversation(file).context("invalid transcript path")?
    } else {
        &key[..24]
    };
    loop {
        if app.closing.load(Ordering::Relaxed) {
            return Ok(());
        }
        let n = collector::read_line(&mut reader, &mut line)?;
        let partial = !packed && n <= collector::MAX_LINE && line.last() != Some(&b'\n');
        if n == 0 || (partial && app.mode != Mode::Agy) {
            break;
        }
        offset += n as u64;
        if n > collector::MAX_LINE {
            stats.oversized += 1;
            continue;
        }
        let row: Value = match serde_json::from_slice(&line) {
            Ok(r) => r,
            Err(_) if partial => break,
            Err(_) if !packed => {
                stats.malformed += 1;
                continue;
            }
            Err(e) => return Err(e.into()),
        };
        if app.mode != Mode::Agy
            && !cp.cursor.seeded
            && matches!(
                text(&row["type"]),
                "rate_limits"
                    | "rate_limit_event"
                    | "assistant"
                    | "assistant/message"
                    | "message"
                    | "status"
                    | "system"
            )
            && let Some(at) = timestamp(&row["timestamp"]).or_else(|| timestamp(&row["time"]))
            && let Some(q) = quota_event(app.mode, &row["rate_limits"], at)
        {
            events.push(q);
        }
        if let Some(reading) = cp.cursor.feed(app.mode, &row, fallback)
            && reading.record.at >= from
        {
            save_row(&tx, reading, &mut seen)?;
        }
    }
    cp.length = length;
    cp.modified = modified;
    tx.execute(
        "INSERT OR REPLACE INTO files VALUES(?,?,?)",
        params![key, offset, serde_json::to_string(&cp)?],
    )?;
    tx.commit()?;
    quota.ingest(db, events);
    stats.bytes += length - start;
    Ok(())
}

fn daily(db: &Connection, from: i64) -> Result<Value> {
    let mut stmt=db.prepare("SELECT strftime('%Y-%m-%d',at/1000,'unixepoch','+8 hours'), json_extract(data,'$.model'),
        SUM(json_extract(data,'$.input')),SUM(json_extract(data,'$.cached')),SUM(json_extract(data,'$.written')),
        SUM(json_extract(data,'$.output')),SUM(json_extract(data,'$.reasoning')) FROM responses WHERE at>=? GROUP BY 1,2 ORDER BY 1")?;
    let mut daily = Vec::<Value>::new();
    let mut rows = stmt.query([from])?;
    while let Some(row) = rows.next()? {
        let date: String = row.get(0)?;
        let model: String = row.get(1)?;
        if daily.last().is_none_or(|d| d["date"] != date) {
            daily.push(json!({"date":date,"models":{}}))
        }
        let d = daily.last_mut().unwrap();
        let input: u64 = row.get(2)?;
        let cached: u64 = row.get(3)?;
        let written: u64 = row.get(4)?;
        let output: u64 = row.get(5)?;
        let reasoning: u64 = row.get(6)?;
        for (key, value) in [
            ("inputTokens", input - cached - written),
            ("cacheReadTokens", cached),
            ("cacheCreationTokens", written),
            ("outputTokens", output),
            ("reasoningOutputTokens", reasoning),
            ("totalTokens", input + output),
        ] {
            d[key] = json!(d[key].as_u64().unwrap_or_default() + value);
            d["models"][&model][key] = json!(value);
        }
    }
    Ok(json!({"sourceVersion":3,"capturedAt":now(),"daily":daily}))
}

// Optional local snapshot for clients that expose limits outside the transcript.
// Read only numeric windows. No credentials, status line or settings are edited.
fn read_quota(app: &App, db: &Connection, q: &mut Quota) {
    let path = app.cfg.state.join("quota.json");
    if let Ok(meta) = fs::symlink_metadata(&path)
        && meta.is_file()
        && meta.len() <= 65536
        && let Some(at) = meta
            .modified()
            .ok()
            .and_then(|s| s.duration_since(UNIX_EPOCH).ok())
            .map(|s| s.as_millis() as i64)
        && let Ok(data) = model::read_json(&path)
    {
        if app.mode == Mode::Agy && data["version"] == 1 && data["windows"].is_array() {
            let items = data["windows"]
                .as_array()
                .into_iter()
                .flatten()
                .take(32)
                .filter(|w| text(&w["limitId"]).starts_with("agy."))
                .filter_map(|w| quota::event(w, at, false))
                .collect();
            q.ingest(db, items);
        } else if let Some(event) =
            quota_event(app.mode, data.get("rate_limits").unwrap_or(&data), at)
        {
            q.ingest(db, vec![event]);
        }
    }
}

fn collect(app: &App) -> Result<()> {
    let db = db::open(&app.cfg)?;
    let root = app.mode.logs(&app.cfg);
    let mut q = Quota::load(&db);
    let mut known = HashMap::new();
    let mut stats = Counters::default();
    let mut day = 0;
    let mut retries = 0usize;
    let started = now();
    let mut last_scan = Instant::now();
    let mut first = true;
    while !app.closing.load(Ordering::Relaxed) {
        let manual = app.rescan.swap(false, Ordering::Relaxed);
        if !first
            && (!manual
                && (now() - app.visible.load(Ordering::Relaxed) > 45_000
                    || last_scan.elapsed() < Duration::from_secs(4))
                || app.paused.load(Ordering::Relaxed))
        {
            thread::sleep(Duration::from_millis(200));
            continue;
        }
        let mut paths = Vec::new();
        let mut failed = 0;
        if app.mode == Mode::Agy {
            for p in agy::transcripts(&root, &mut failed) {
                if let Ok(m) = fs::metadata(&p) {
                    paths.push((p, signature(&m)));
                }
            }
        } else {
            failed = usize::from(files(&root, 0, &mut paths).is_err());
        }
        let start = day_start(now());
        let from = start - 89 * DAY;
        let mut dirty = first || day != start || manual;
        if day != start {
            db.execute("DELETE FROM responses WHERE at<?", [from])?;
            day = start;
        }
        paths.sort_by_key(|(_, (_, modified))| *modified);
        let mut newest = HashMap::new();
        for (p, sig) in paths {
            if app.closing.load(Ordering::Relaxed) {
                return Ok(());
            }
            if (sig.1 / 1_000_000) < from as u64 {
                continue;
            }
            if known.get(&p) != Some(&sig) {
                if index_file(app, &db, &mut q, &p, &mut stats, from).is_err() {
                    failed += 1;
                    continue;
                }
                dirty = true;
            }
            newest.insert(p, sig);
        }
        let changed = known.len() != newest.len();
        known = newest;
        read_quota(app, &db, &mut q);
        let old = app.view();
        if dirty || changed || retries != failed || old.quota != q.status() {
            let titles = if app.mode == Mode::Agy {
                agy::relationships(&root, known.keys(), &db)?
            } else {
                HashMap::new()
            };
            let agents = db::Directory::load(&db, titles)?;
            let limits = db::update_samples(&db, &mut Samples::default())?;
            let (live, recent) = db::recent(&db, &limits, &agents)?;
            let costs = db::prices_since(&db, from)?;
            let hourly = json!({"start":start,"rows":db::hourly_usage(&db,start)?});
            let total: u64 = costs.iter().filter_map(|d| d["records"].as_u64()).sum();
            let last = recent.first().and_then(|r| r["at"].as_i64());
            let summary = daily(&db, from)?;
            let status = json!({"sourceReady":failed==0,"discovered":true,"files":known.len(),"records":total,"lastEvent":last,
                "sourcePresent":if app.mode==Mode::Agy{!known.is_empty()}else{root.is_dir()},"failedFiles":failed,"unresolvedParents":0,"backlog":0,"startedAt":started,
                "errors":failed,"malformed":stats.malformed,"oversized":stats.oversized,"bytesRead":stats.bytes,
                "compressedFiles":known.keys().filter(|p|compressed(p)).count(),"scanning":false,
                "error":(failed>0).then_some("部分本机日志暂时无法读取，后台将重试。")});
            *app.snapshot.write().unwrap() = Arc::new(collector::Snapshot {
                live,
                recent,
                agents,
                limits,
                costs,
                hourly,
                stats: status,
                quota: q.status(),
                forecast: q.forecast.clone(),
                ready: failed == 0,
                last_changed: 0,
                pending: false,
                summary,
            });
        }
        first = false;
        retries = failed;
        last_scan = Instant::now();
    }
    Ok(())
}

// Explicit, opt-in stdin adapter. The caller can pass a full status line,
// but retain only quota identifiers, percentages and timestamps.
pub fn statusline(cfg: &Config, mode: Mode) -> Result<()> {
    let mut bytes = Vec::new();
    std::io::stdin()
        .lock()
        .take(1_048_577)
        .read_to_end(&mut bytes)?;
    ensure!(bytes.len() <= 1_048_576, "status line too large");
    let payload: Value = serde_json::from_slice(&bytes).context("invalid status line")?;
    let at = now();
    if mode == Mode::Agy {
        let windows = agy::windows(&payload, at);
        if !windows.is_empty() {
            agy::store(&mode.config(cfg)?.state, &windows)?;
            let mut labels = Vec::new();
            for q in &windows {
                let mut label = text(&q["limitName"]).to_owned();
                for key in ["primary", "secondary"] {
                    let w = &q[key];
                    if let Some(used) = w["usedPercent"].as_f64()
                        && w["resetAt"].as_f64().is_none_or(|s| s * 1000. > at as f64)
                    {
                        let name = if w["minutes"].as_f64() == Some(300.) {
                            "5h"
                        } else {
                            "7d"
                        };
                        label.push_str(&format!(" {name} {:.0}%", 100. - used));
                    }
                }
                labels.push(label);
            }
            println!("{}", labels.join(" | "));
            return Ok(());
        }
    }
    let Some(event) = quota_event(mode, payload.get("rate_limits").unwrap_or(&payload), at) else {
        println!("{}  5h —  7d —", mode.label());
        return Ok(());
    };
    let mut safe = json!({});
    let mut display = ["—".to_string(), "—".to_string()];
    for key in ["primary", "secondary"] {
        let w = &event[key];
        let (i, label) = match w["minutes"].as_f64() {
            Some(300.) => (0, "five_hour"),
            Some(10080.) => (1, "seven_day"),
            _ => continue,
        };
        let Some(used) = w["usedPercent"].as_f64() else {
            continue;
        };
        let reset = w["resetAt"].as_f64().map(|x| x as i64);
        safe[label] = json!({"used_percentage":used,"resets_at":reset});
        if reset.is_none_or(|t| t > at / 1000) {
            display[i] = format!("{:.0}%", 100. - used)
        }
    }
    if !safe.as_object().unwrap().is_empty() {
        let target = mode.config(cfg)?.state.join("quota.json");
        model::save_json(&target, &safe)?;
    }
    println!("{}  5h {}  7d {}", mode.label(), display[0], display[1]);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dsh_seed_and_step_timings_survive_an_incremental_read() {
        let t = now() - 1_000;
        let mut cursor = Cursor::default();
        let message = json!({"type":"assistant/message","time":t,"data":{"step":2,"turn":1,
             "message":{"id":"answer","source":{"model":"test/agent"}},
             "usage":{"inputTokens":10,"cacheReadTokens":5,"outputTokens":8,"reasoningTokens":2}}});
        let feed = |c: &mut Cursor, v: &Value| c.feed(Mode::Dsh, v, "fallback");
        feed(
            &mut cursor,
            &json!({"type":"session","id":"s","isSeeded":true}),
        );
        assert!(feed(&mut cursor, &message).is_none());
        feed(&mut cursor, &json!({"type":"session/end-seed"}));
        feed(
            &mut cursor,
            &json!({"type":"step/start","time":t-2300,"data":{"turn":1,"step":2}}),
        );
        feed(
            &mut cursor,
            &json!({"type":"assistant/chunk","time":t-1700,"data":{"turn":1,"step":2}}),
        );
        let mut resume: Cursor =
            serde_json::from_slice(&serde_json::to_vec(&cursor).unwrap()).unwrap();
        let r = feed(&mut resume, &message).unwrap().record;
        assert_eq!(
            (r.duration, r.stream, r.first_delay),
            (Some(2300), Some(1700), Some(600))
        );
        assert_eq!((r.input, r.output, r.reasoning, r.total), (15, 8, 2, 23));
        assert_eq!(r.model, "test/agent");
        let unpaired = feed(&mut resume, &message).unwrap().record;
        assert!(unpaired.duration.is_none() && unpaired.stream.is_none());
    }

    #[test]
    fn reject_unrelated_messages_and_invalid_native_readings() {
        let row = json!({"type":"message","timestamp":now(),"message":{"role":"user","usage":{"input":1,"output":2}}});
        for mode in [Mode::Pi, Mode::Dsh, Mode::Claude, Mode::Agy] {
            assert!(Cursor::default().feed(mode, &row, "unused").is_none());
            assert!(quota_event(mode,&json!({"five_hour":{"used_percentage":-0.1},"seven_day":{"used_percentage":105}}),now()).is_none());
        }
        let malformed = json!({"type":"assistant","timestamp":now(),"message":{"role":"assistant","usage":{"input_tokens":-1,"output_tokens":2}}});
        assert!(
            Cursor::default()
                .feed(Mode::Claude, &malformed, "unused")
                .is_none()
        );
    }
}
