//! Read only the fields needed to replay quota transitions. Nothing in this
//! cache is persisted. In particular it is independent of the pricing ledger.
use super::{DAY, WEEK};
use crate::{
    collector, db,
    model::{Config, digest, text, time, valid_id},
    pricing,
};
use anyhow::{Result, ensure};
use serde_json::Value;
use std::{
    collections::HashMap,
    fs::{self, File},
    io::{BufRead, Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    time::SystemTime,
};

#[derive(Clone, Copy, Debug)]
pub(super) struct Reading {
    pub at: i64,
    pub reset: i64,
    pub pct: f64,
    pub plan: Plan,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
pub(super) enum Plan {
    Plus,
    Pro,
    Lite,
    Business,
    #[default]
    Unknown,
    Other,
}
impl Plan {
    fn parse(v: &Value) -> Self {
        match text(v).to_ascii_lowercase().as_str() {
            "pro" => Self::Pro,
            "prolite" | "pro_lite" => Self::Lite,
            "plus" => Self::Plus,
            "business" | "team" => Self::Business,
            "" | "unknown" => Self::Unknown,
            _ => Self::Other,
        }
    }
    pub fn label(self) -> &'static str {
        match self {
            Self::Plus => "Plus",
            Self::Pro => "Pro",
            Self::Lite => "Pro Lite",
            Self::Business => "Business",
            Self::Unknown => "unknown",
            Self::Other => "other",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Speed {
    Standard,
    Fast,
    Ultra,
    Unknown,
    Unsupported,
}
fn speed(p: &Value) -> Option<Speed> {
    let s = p
        .get("service_tier")
        .or_else(|| p.get("serviceTier"))?
        .as_str()?;
    Some(match s {
        "default" | "standard" => Speed::Standard,
        "priority" | "fast" => Speed::Fast,
        "ultrafast" | "ultra_fast" => Speed::Ultra,
        "" | "auto" | "unknown" => Speed::Unknown,
        _ => Speed::Unsupported,
    })
}

#[derive(Clone)]
pub(super) struct Request {
    pub at: i64,
    pub model: String,
    pub id: String,
    turn: String,
    tier: Option<Speed>,
    fallback: Option<Speed>,
    input: u64,
    cached: u64,
    output: u64,
}
impl Request {
    // Published included-usage credit rates per million tokens. Never use
    // API dollars as a proxy for credits. Source and snapshot date in README.
    fn price(&self, plan: Plan, hint: Option<Speed>) -> (Option<f64>, bool) {
        let m = self.model.as_str();
        let value = match m {
            "gpt-6.3-astra" | "gpt-6.2-astra" | "gpt-6.2-astra-law" => [200., 10., 1000.],
            "gpt-6.2-sol" | "gpt-6.2-sol-work" | "gpt-6.1-sol" => [50., 2.5, 250.],
            "gpt-6.1-terra" => [25., 1.25, 125.],
            "gpt-6-astra" | "gpt-6-astra-law" | "gpt-6-rosalind-research" => [250., 25., 1250.],
            "gpt-6-sol" => [50., 5., 250.],
            "gpt-6-luna" => [2.5, 0.25, 12.5],
            "gpt-5.6-sol" => [125., 12.5, 750.],
            "gpt-5.6-terra" => [50., 5., 300.],
            "gpt-5.6-luna" => [5., 0.5, 30.],
            "gpt-5.3-codex" | "gpt-5.2" => [43.75, 4.375, 350.],
            _ => return (None, false),
        };
        if plan == Plan::Other {
            return (None, false);
        }
        let tier = self
            .tier
            .or(hint)
            .or(self.fallback)
            .unwrap_or(Speed::Unknown);
        let factor = match tier {
            Speed::Standard | Speed::Unknown => 1.,
            // Last full UTC day guaranteed by the time-limited Business rate.
            Speed::Fast if plan == Plan::Business && self.at < 1798761600000 => 1.,
            Speed::Fast if matches!(plan, Plan::Unknown | Plan::Business) => return (None, false),
            Speed::Fast if matches!(m, "gpt-6.1-terra" | "gpt-6-luna") => 2.5,
            Speed::Fast => 2.,
            Speed::Ultra if matches!(m, "gpt-6.2-astra" | "gpt-6.2-sol" | "gpt-6.2-sol-work") => 6.,
            Speed::Ultra if matches!(m, "gpt-6-astra" | "gpt-6.1-sol") => 8.,
            _ => return (None, false),
        };
        let raw = (self.input - self.cached) as f64 * value[0]
            + self.cached as f64 * value[1]
            + self.output as f64 * value[2];
        (
            Some(factor * raw / 1e6),
            tier == Speed::Unknown || plan == Plan::Unknown,
        )
    }
}

#[derive(Default)]
struct FileState {
    size: u64,
    offset: u64,
    modified: Option<SystemTime>,
    thread: String,
    account: String,
    born: i64,
    model: String,
    turn: String,
    settings: HashMap<String, (i64, Speed)>,
    turns: HashMap<String, Speed>,
    requests: Vec<Request>,
    readings: Vec<Reading>,
}
fn key(id: &str) -> String {
    if id.is_empty() {
        String::new()
    } else {
        digest(id.as_bytes())
    }
}
impl FileState {
    fn feed(&mut self, row: &Value, since: i64) {
        let p = &row["payload"];
        let kind = text(&row["type"]);
        let Some(at) = time(&row["timestamp"]) else {
            return;
        };
        if kind == "session_meta" {
            if self.thread.is_empty() {
                self.thread = text(&p["id"]).to_owned();
                if self.thread.is_empty() {
                    self.thread = text(&p["thread_id"]).to_owned()
                }
                self.account = key(text(&p["creator_account_id"]));
                self.born = at;
                self.model = text(&p["model"]).to_owned();
            }
            return;
        }
        let thread = text(&p["thread_id"]);
        if self.thread.is_empty() || at < self.born || (!thread.is_empty() && thread != self.thread)
        {
            return;
        }
        let event = if kind == "event_msg" {
            text(&p["type"])
        } else {
            kind
        };
        let turn = text(&p["turn_id"]);
        if matches!(
            event,
            "task_started" | "turn_context" | "task_complete" | "turn_completed"
        ) {
            if !turn.is_empty() {
                self.turn = turn.to_owned()
            }
            if !text(&p["model"]).is_empty() {
                self.model = text(&p["model"]).to_owned()
            }
            if !turn.is_empty()
                && let Some(s) = speed(p)
            {
                self.turns
                    .entry(turn.to_owned())
                    .and_modify(|old| {
                        if *old != s {
                            *old = Speed::Unknown
                        }
                    })
                    .or_insert(s);
            }
        } else if event == "thread_settings_applied" {
            let settings = &p["thread_settings"];
            let model = text(&settings["model"]);
            if !model.is_empty() {
                self.model = model.to_owned();
                if let Some(s) = speed(settings) {
                    self.settings.insert(self.model.clone(), (at, s));
                }
            }
        } else if at >= since && event == "token_count" {
            let r = &p["rate_limits"];
            if !matches!(text(&r["limit_id"]), "" | "codex") {
                return;
            }
            for slot in ["primary", "secondary"] {
                let v = &r[slot];
                if v["window_minutes"].as_f64() != Some(10080.) {
                    continue;
                }
                let Some(mut reset) = time(&v["resets_at"]) else {
                    continue;
                };
                if reset < 10_000_000_000 {
                    reset = reset.saturating_mul(1000)
                }
                let Some(pct) = v["used_percent"]
                    .as_f64()
                    .filter(|x| (0.0..=100.0).contains(x))
                else {
                    continue;
                };
                if reset > at && reset - at <= WEEK + 120_000 {
                    self.readings.push(Reading {
                        at,
                        reset,
                        pct,
                        plan: Plan::parse(&r["plan_type"]),
                    });
                }
            }
        } else if at >= since && event == "token_usage_record" {
            let id = text(&p["response_id"]);
            if !valid_id(id, 256) {
                return;
            }
            let usage = &p["usage"];
            let (Some(input), Some(output)) = (
                usage["input_tokens"].as_u64(),
                usage["output_tokens"].as_u64(),
            ) else {
                return;
            };
            let cached = usage["cached_input_tokens"].as_u64().unwrap_or_default();
            if cached > input
                || input > 1_000_000_000_000
                || output > 1_000_000_000_000
                || input + output == 0
            {
                return;
            }
            let m = text(&p["model"]);
            let m = if m.is_empty() { &self.model } else { m };
            let fallback = self
                .settings
                .get(m)
                .filter(|(t, _)| *t <= at)
                .map(|(_, s)| *s);
            self.requests.push(Request {
                at,
                model: if valid_id(m, 128) {
                    m.to_owned()
                } else {
                    "unknown".into()
                },
                id: id.to_owned(),
                turn: if turn.is_empty() {
                    self.turn.clone()
                } else {
                    turn.to_owned()
                },
                tier: speed(p),
                fallback,
                input,
                cached,
                output,
            });
        }
    }
    fn append(&mut self, path: &Path, since: i64, stop: &dyn Fn() -> bool) -> Result<()> {
        let mut file = File::open(path)?;
        let meta = file.metadata()?;
        let size = meta.len();
        let modified = meta.modified()?;
        if self.size == size && self.modified == Some(modified) {
            return Ok(());
        }
        let packed = path.extension().is_some_and(|v| v == "zst");
        if packed || size <= self.size {
            *self = Self::default()
        }
        file.seek(SeekFrom::Start(self.offset))?;
        let limit = size - self.offset;
        let mut reader = collector::log_reader(file.take(limit), packed, limit)?;
        let mut line = Vec::new();
        loop {
            ensure!(!stop(), "closing");
            line.clear();
            // Skip large tool outputs without decoding their text. Keep a
            // hard cap even for a damaged file with a missing newline.
            let n = (&mut reader)
                .take(collector::MAX_LINE as u64 + 1)
                .read_until(b'\n', &mut line)?;
            if n == 0 {
                break;
            }
            if n > collector::MAX_LINE {
                if line.last() != Some(&b'\n') {
                    self.offset += reader.skip_until(b'\n')? as u64;
                }
                self.offset += n as u64;
                continue;
            }
            if !packed && line.last() != Some(&b'\n') {
                break;
            }
            self.offset += n as u64;
            let head = &line[..line.len().min(240)];
            if head.windows(15).any(|w| w == b"\"response_item\"") {
                continue;
            }
            if ![
                "session_meta",
                "turn_context",
                "token_usage_record",
                "token_count",
                "thread_settings_applied",
                "task_started",
                "task_complete",
                "turn_completed",
            ]
            .iter()
            .any(|name| head.windows(name.len()).any(|w| w == name.as_bytes()))
            {
                continue;
            }
            if let Ok(row) = serde_json::from_slice::<Value>(&line) {
                self.feed(&row, since)
            }
        }
        self.size = size;
        self.modified = Some(modified);
        Ok(())
    }
}

pub(super) struct Spend<'a> {
    pub request: &'a Request,
    pub usd: Option<f64>,
    hint: Option<Speed>,
}
impl Spend<'_> {
    pub fn cost(&self, plan: Plan) -> (Option<f64>, bool) {
        self.request.price(plan, self.hint)
    }
}
#[derive(Default)]
pub(super) struct Account<'a> {
    pub readings: Vec<Reading>,
    pub spend: Vec<Spend<'a>>,
    pub activity: Vec<(i64, i64)>,
}

#[derive(Default)]
pub(super) struct Index {
    files: HashMap<PathBuf, FileState>,
}
fn paths(dir: &Path, since: i64, out: &mut Vec<PathBuf>, depth: u8) {
    if depth == 0 {
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let Ok(kind) = entry.file_type() else {
            continue;
        };
        let path = entry.path();
        if kind.is_dir() {
            paths(&path, since, out, depth - 1)
        } else if kind.is_file()
            && (path.to_string_lossy().ends_with(".jsonl")
                || path.to_string_lossy().ends_with(".jsonl.zst"))
            && entry.metadata().and_then(|m| m.modified()).is_ok_and(|t| {
                t.duration_since(SystemTime::UNIX_EPOCH)
                    .unwrap_or_default()
                    .as_millis()
                    >= since as u128
            })
        {
            out.push(path)
        }
    }
}
fn thread_accounts(home: &Path) -> Result<HashMap<String, String>> {
    let conn = db::readonly(&home.join("state_5.sqlite"))?;
    let mut stmt = conn.prepare(
        "SELECT id,creator_account_id FROM threads WHERE creator_account_id IS NOT NULL",
    )?;
    let rows = stmt.query_map([], |r| Ok((r.get(0)?, key(&r.get::<_, String>(1)?))))?;
    Ok(rows.flatten().collect())
}
fn prices(
    cfg: &Config,
    ids: &[&str],
    versions: &pricing::Versions,
) -> Result<HashMap<String, f64>> {
    if ids.is_empty() {
        return Ok(HashMap::new());
    }
    let conn = db::readonly(&cfg.db())?;
    // A response can finish just before the 30-day boundary and report
    // its usage just after it. Window the usage once, then match by ID.
    let mut stmt = conn.prepare(
        "SELECT id,amount,CASE WHEN json_extract(data,'$.basis')='base' THEN NULL ELSE data END FROM charges
        WHERE id IN (SELECT value FROM json_each(?1)) AND amount>=0",
    )?;
    let rows = stmt.query_map([serde_json::to_string(ids)?], |r| {
        let amount: f64 = r.get(1)?;
        let base = match r.get_ref(2)?.as_str_or_null()? {
            None => Some(amount),
            Some(raw) => serde_json::from_str::<Value>(raw).ok().and_then(|mut c| {
                pricing::normalize_base(&mut c, versions);
                c["amount"].as_f64()
            }),
        };
        let id = r.get(0)?;
        Ok(base.map(|v| (id, v)))
    })?;
    Ok(rows.flatten().flatten().collect())
}
fn activity(home: &Path, since: i64) -> Result<HashMap<String, Vec<(i64, i64)>>> {
    let conn = db::readonly(&home.join("sqlite/codex.db"))?;
    let mut stmt = conn.prepare(
        "SELECT host_id,source_created_at,source_updated_at FROM local_thread_catalog
       WHERE source_kind='chatgpt' AND source_updated_at>=? AND length(host_id)<=256",
    )?;
    let rows = stmt.query_map([since / 1000], |r| {
        Ok((
            r.get::<_, String>(0)?,
            r.get::<_, f64>(1)?,
            r.get::<_, f64>(2)?,
        ))
    })?;
    let mut result = HashMap::new();
    for (host, a, b) in rows.flatten() {
        if let Some((id, _)) = host
            .strip_prefix("chatgpt:")
            .and_then(|h| h.split_once(':'))
            && !id.is_empty()
            && b >= a
        {
            // Timestamps are hints, never evidence that a conversation stayed
            // active throughout the span between creation and its last edit.
            for t in [a, b] {
                let ms = (t * 1000.) as i64;
                if ms >= since && ms < i64::MAX - 120000 {
                    result
                        .entry(key(id))
                        .or_insert_with(Vec::new)
                        .push((ms - 120000, ms + 120000));
                }
            }
        }
    }
    for spans in result.values_mut() {
        spans.sort_unstable();
        let mut merged = Vec::<(i64, i64)>::new();
        for (a, b) in spans.drain(..) {
            if let Some(last) = merged.last_mut()
                && last.1 >= a
            {
                last.1 = last.1.max(b)
            } else {
                merged.push((a, b))
            }
        }
        *spans = merged;
    }
    Ok(result)
}
impl Index {
    pub fn scan(
        &mut self,
        cfg: &Config,
        versions: &pricing::Versions,
        now: i64,
        stop: &dyn Fn() -> bool,
    ) -> Result<(HashMap<String, Account<'_>>, usize)> {
        let since = now - 30 * DAY;
        let mut files = Vec::new();
        for dir in ["sessions", "archived_sessions"] {
            paths(&cfg.home.join(dir), since, &mut files, 7)
        }
        files.sort();
        let mut failed = 0;
        let mut keep = HashMap::new();
        for path in files {
            ensure!(!stop(), "closing");
            let mut file = self.files.remove(&path).unwrap_or_default();
            if file.append(&path, since, stop).is_err() {
                failed += 1;
                continue;
            }
            keep.insert(path, file);
        }
        self.files = keep;
        let ids = thread_accounts(&cfg.home).unwrap_or_default();
        let request_ids = self
            .files
            .values()
            .flat_map(|f| &f.requests)
            .filter(|r| (since..=now).contains(&r.at))
            .map(|r| r.id.as_str())
            .collect::<Vec<_>>();
        let usd = prices(cfg, &request_ids, versions).unwrap_or_default();
        let mut activity = activity(&cfg.home, since).unwrap_or_default();
        let mut results = HashMap::<String, Account>::new();
        let mut seen = std::collections::HashSet::new();
        let mut sorted = self.files.iter().collect::<Vec<_>>();
        sorted.sort_by_key(|(p, _)| *p);
        for (_, file) in sorted {
            let account = if file.account.is_empty() {
                ids.get(&file.thread).unwrap_or(&file.account)
            } else {
                &file.account
            };
            let entry = results.entry(account.clone()).or_default();
            entry.readings.extend(
                file.readings
                    .iter()
                    .copied()
                    .filter(|p| p.at >= since && p.at <= now),
            );
            for r in &file.requests {
                if r.at < since || r.at > now || !seen.insert(&r.id) {
                    continue;
                }
                entry.spend.push(Spend {
                    request: r,
                    usd: usd.get(&r.id).copied(),
                    hint: file.turns.get(&r.turn).copied(),
                });
            }
        }
        for (id, a) in &mut results {
            a.readings.sort_by_key(|r| r.at);
            a.spend.sort_by_key(|r| r.request.at);
            a.activity = activity.remove(id).unwrap_or_default();
        }
        Ok((results, failed))
    }
}
