use crate::{
    App,
    db::{self, Directory},
    model::{DAY, Limits, Record, Samples, day_start, digest, now, text, time, valid_id},
    parser::{Parser, history_row},
    pricing::Versions,
    quota::{self, Quota},
};
use anyhow::{Context, Result, ensure};
use notify::{EventKind, RecursiveMode, Watcher};
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    fs::{self, File, OpenOptions},
    io::{BufRead, BufReader, BufWriter, Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    sync::{Arc, atomic::Ordering, mpsc},
    time::{Duration, Instant, UNIX_EPOCH},
};

pub(crate) const MAX_LINE: usize = 16 * 1024 * 1024;
const MIRROR_VERSION: u64 = 3;
#[derive(Default)]
pub struct Snapshot {
    pub summary: Value,
    pub live: Vec<Record>,
    pub recent: Vec<Value>,
    pub costs: Vec<Value>,
    pub hourly: Value,
    pub quota: Value,
    pub forecast: Arc<crate::forecast::Series>,
    pub stats: Value,
    pub limits: Limits,
    pub agents: Directory,
    pub last_changed: i64,
    pub ready: bool,
    pub pending: bool,
}

#[derive(Default)]
struct Progress {
    bytes: u64,
    lines: u64,
    malformed: u64,
    oversized: u64,
    added: u64,
    failed: HashSet<PathBuf>,
    files: HashMap<PathBuf, (u64, u128)>,
    parents: HashSet<String>,
    known: HashSet<String>,
    last_event: Option<i64>,
    started: i64,
    errors: u64,
}
fn is_log(p: &Path) -> bool {
    p.file_name()
        .and_then(|s| s.to_str())
        .is_some_and(|s| s.ends_with(".jsonl") || s.ends_with(".jsonl.zst"))
}
fn stamp(m: &fs::Metadata) -> u128 {
    m.modified()
        .ok()
        .and_then(|v| v.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |v| v.as_nanos())
}
fn paths(dir: &Path, files: &mut Vec<PathBuf>) {
    if let Ok(entries) = fs::read_dir(dir) {
        for entry in entries.flatten() {
            let p = entry.path();
            let Ok(t) = entry.file_type() else { continue };
            if t.is_dir() {
                paths(&p, files)
            } else if t.is_file() && is_log(&p) {
                files.push(p);
            }
        }
    }
}
fn parent(p: &Value) -> Option<&str> {
    [
        &p["forked_from_id"],
        &p["parent_thread_id"],
        &p["source"]["subagent"]["thread_spawn"]["parent_thread_id"],
    ]
    .into_iter()
    .filter_map(Value::as_str)
    .find(|s| valid_id(s, 160))
}
fn register(progress: &mut Progress, p: &Value) {
    if let Some(id) = p["id"].as_str().or_else(|| p["thread_id"].as_str()) {
        progress.known.insert(id.to_owned());
    }
    if let Some(p) = parent(p) {
        progress.parents.insert(p.to_owned());
    }
}

// Read one complete line with bounded allocation. For a growing plain file the
// checkpoint advances only to a newline, even if the last UTF-8 scalar is split.
pub(crate) fn read_line(input: &mut dyn BufRead, line: &mut Vec<u8>) -> Result<usize> {
    line.clear();
    let mut total = 0usize;
    loop {
        let bytes = input.fill_buf()?;
        if bytes.is_empty() {
            return Ok(total);
        }
        let end = bytes.iter().position(|b| *b == b'\n');
        let n = end.map_or(bytes.len(), |i| i + 1);
        if line.len() <= MAX_LINE {
            line.extend_from_slice(&bytes[..n.min(MAX_LINE + 1 - line.len())]);
        }
        total += n;
        input.consume(n);
        if end.is_some() {
            return Ok(total);
        }
    }
}

#[derive(Default)]
struct Feed {
    parser: Parser,
    offset: u64,
    rows: Vec<Record>,
    quotas: Vec<Value>,
    agents: Vec<Value>,
    lines: u64,
    oversized: u64,
    malformed: u64,
}
impl Feed {
    fn read(
        &mut self,
        reader: &mut dyn BufRead,
        out: &mut dyn Write,
        compressed: bool,
        cutoff: i64,
    ) -> Result<()> {
        let mut line = Vec::new();
        loop {
            let n = read_line(reader, &mut line)?;
            if n == 0 {
                break;
            }
            if !compressed && n <= MAX_LINE && line.last() != Some(&b'\n') {
                break;
            }
            self.offset += n as u64;
            self.lines += 1;
            if n > MAX_LINE {
                self.oversized += 1;
                continue;
            }
            let row: Value = match serde_json::from_slice(&line) {
                Ok(v) => v,
                Err(_) if !compressed => {
                    self.malformed += 1;
                    continue;
                }
                Err(e) => return Err(e.into()),
            };
            let p = &row["payload"];
            if row["type"] == "session_meta"
                && (self.parser.thread.is_empty() || text(&p["id"]) == self.parser.thread)
            {
                let mut safe = json!({});
                for k in [
                    "id",
                    "thread_id",
                    "parent_thread_id",
                    "forked_from_id",
                    "agent_path",
                    "agent_nickname",
                    "agent_role",
                    "source",
                ] {
                    if let Some(v) = p.get(k) {
                        safe[k] = v.clone();
                    }
                }
                self.agents.push(safe);
            }
            if let Some(clean) = history_row(&row) {
                serde_json::to_writer(&mut *out, &clean)?;
                out.write_all(b"\n")?;
            }
            if row["type"] == "event_msg"
                && p["type"] == "token_count"
                && let Some(at) = time(&row["timestamp"])
                && self.parser.accepts(p, at)
                && let Some(q) = quota::event(&p["rate_limits"], at, true)
            {
                self.quotas.push(q);
            }
            if let Some(r) = self.parser.feed(&row)
                && r.at >= cutoff
                && r.valid()
            {
                self.rows.push(r);
            }
        }
        Ok(())
    }
}

pub(crate) fn log_reader(
    source: std::io::Take<File>,
    compressed: bool,
    size: u64,
) -> Result<Box<dyn BufRead>> {
    let reader: Box<dyn BufRead> = if compressed {
        ensure!(size >= 4, "truncated zstd");
        let mut decoder = zstd::stream::read::Decoder::new(source)?;
        decoder.window_log_max(24)?;
        Box::new(BufReader::new(decoder))
    } else {
        Box::new(BufReader::new(source))
    };

    Ok(reader)
}

pub fn replay(path: &Path) -> Result<Vec<Record>> {
    let file = File::open(path)?;
    let size = file.metadata()?.len();
    let compressed = path.extension().is_some_and(|v| v == "zst");
    let mut reader = log_reader(file.take(size), compressed, size)?;
    let mut feed = Feed::default();
    feed.read(&mut reader, &mut std::io::sink(), compressed, 0)?;
    Ok(feed.rows)
}

struct Collector {
    db: Connection,
    spool: PathBuf,
    progress: Progress,
    quota: Quota,
    samples: Samples,
    limits: Limits,
    directory: Directory,
    last_changed: i64,
    costs: Vec<Value>,
    hourly: Value,
    price_revision: usize,
    agents_due: Instant,
}
impl Collector {
    fn new(app: &App) -> Result<Self> {
        let spool = app.cfg.state.join("history-source").join("sessions");
        fs::create_dir_all(&spool)?;
        let db = db::open(&app.cfg)?;
        let versions = app.prices.lock().unwrap().versions.clone();
        db::normalize_codex_costs(&db, &versions)?;
        db.execute("DELETE FROM responses WHERE at<?", [now() - 30 * DAY])?;
        let mut samples = Samples::default();
        let limits = db::update_samples(&db, &mut samples)?;
        let directory = Directory::load(&db, HashMap::new())?;
        let quota = Quota::load(&db);
        Ok(Self {
            costs: db::daily_prices(&db)?,
            hourly: Value::Null,
            db,
            spool,
            progress: Progress {
                started: now(),
                ..Progress::default()
            },
            quota,
            samples,
            limits,
            directory,
            last_changed: 0,
            price_revision: usize::MAX,
            agents_due: Instant::now(),
        })
    }

    fn process(&mut self, file: &Path, versions: &Versions) -> Result<()> {
        let meta = fs::symlink_metadata(file)?;
        if !meta.file_type().is_file() {
            return Ok(());
        }
        let fingerprint = (meta.len(), stamp(&meta));
        let mtime = fingerprint.1 as f64 / 1e6;
        if self.progress.files.get(file) == Some(&fingerprint) {
            return Ok(());
        }
        let filename = file.to_string_lossy();
        let compressed = filename.ends_with(".zst");
        let mirror = self
            .spool
            .join(format!("rollout-{}.jsonl", digest(filename.as_bytes())));
        let stored = self
            .db
            .query_row(
                "SELECT offset,state FROM files WHERE path=?",
                [filename.as_ref()],
                |r| Ok((r.get::<_, u64>(0)?, r.get::<_, String>(1)?)),
            )
            .optional()?;
        let (offset, saved) = stored
            .map(|(n, s)| (n, serde_json::from_str::<Value>(&s).unwrap_or_default()))
            .unwrap_or_default();
        let bytes = saved["spoolBytes"].as_u64().unwrap_or(0);
        let same_time = (saved["mtime"].as_f64().unwrap_or_default() - mtime).abs() < 0.01;
        let unchanged = same_time && saved["size"].as_u64() == Some(meta.len());
        let parser = Parser::restore(&saved["parser"]);
        let valid = saved["version"] == MIRROR_VERSION
            && saved["complete"] == true
            && saved["published"] == true
            && parser.is_some()
            && fs::metadata(&mirror).is_ok_and(|m| m.len() >= bytes);
        let resume = valid
            && !compressed
            && offset <= meta.len()
            && (unchanged || saved["size"].as_u64().is_some_and(|old| meta.len() > old));
        if valid && unchanged {
            let mut existing = OpenOptions::new().read(true).write(true).open(&mirror)?;
            if existing.metadata()?.len() > bytes {
                existing.set_len(bytes)?;
            }
            if let Some(p) = &parser {
                self.progress.known.insert(p.thread.clone());
            }
            let mut first = String::new();
            if BufReader::new((&mut existing).take(16_384))
                .read_line(&mut first)
                .is_ok()
                && let Ok(row) = serde_json::from_str::<Value>(&first)
            {
                register(&mut self.progress, &row["payload"]);
            }
            self.progress.files.insert(file.into(), fingerprint);
            return Ok(());
        }

        let mut input = File::open(file)?;
        let start = if resume { offset } else { 0 };
        input.seek(SeekFrom::Start(start))?;
        let source = input.take(meta.len() - start);
        let mut reader = log_reader(source, compressed, meta.len())?;
        let mut feed = Feed {
            parser: if resume {
                parser.unwrap()
            } else {
                Parser::default()
            },
            offset: start,
            ..Feed::default()
        };
        // Replacements stay private until the complete compressed stream validates.
        let mut staging = tempfile::NamedTempFile::new_in(&self.spool)?;
        {
            let mut output = BufWriter::new(staging.as_file_mut());
            feed.read(
                &mut reader,
                &mut output,
                compressed,
                day_start(now()) - 29 * DAY,
            )?;
            output.flush()?;
        }
        let added_bytes = staging.as_file().metadata()?.len();
        let spool_bytes = if resume {
            bytes + added_bytes
        } else {
            added_bytes
        };
        let checkpoint = json!({"version":MIRROR_VERSION,"parser":feed.parser,"spoolBytes":spool_bytes,"published":true,
            "complete":true,"size":meta.len(),"mtime":mtime});
        let tx = self.db.unchecked_transaction()?;
        for p in &feed.agents {
            db::ingest_agent(&tx, p)?;
        }
        let mut inserted = 0;
        for row in &feed.rows {
            if db::insert(&tx, row, versions)? {
                inserted += 1;
            }
        }
        tx.execute(
            "INSERT OR REPLACE INTO files VALUES(?,?,?)",
            params![filename.as_ref(), feed.offset, checkpoint.to_string()],
        )?;
        if resume {
            let mut f = OpenOptions::new().write(true).open(&mirror)?;
            f.set_len(bytes)?;
            f.seek(SeekFrom::End(0))?;
            staging.as_file_mut().rewind()?;
            std::io::copy(staging.as_file_mut(), &mut f)?;
            f.flush()?;
        } else {
            staging.persist(&mirror)?;
        }
        tx.commit()?;
        self.quota.ingest(&self.db, feed.quotas);
        if !feed.agents.is_empty() {
            self.agents_due = Instant::now();
        }
        for p in &feed.agents {
            register(&mut self.progress, p);
        }
        self.progress.known.insert(feed.parser.thread);
        self.progress.files.insert(file.into(), fingerprint);
        self.progress.lines += feed.lines;
        self.progress.malformed += feed.malformed;
        self.progress.oversized += feed.oversized;
        self.progress.bytes += meta.len() - start;
        self.progress.added += inserted;
        for row in &feed.rows {
            self.progress.last_event = Some(self.progress.last_event.unwrap_or(0).max(row.at));
        }
        if added_bytes > 0 || inserted > 0 {
            self.last_changed = now();
        }
        Ok(())
    }
    fn publish(&mut self, app: &App, remaining: usize, discovered: bool) -> Result<()> {
        if self.agents_due <= Instant::now() {
            let titles = db::titles(&self.db, &app.cfg.home)
                .unwrap_or_else(|_| self.directory.titles.clone());
            self.directory = Directory::load(&self.db, titles)?;
            self.agents_due = Instant::now() + Duration::from_secs(60);
        }
        let latest: i64 =
            self.db
                .query_row("SELECT coalesce(max(rowid),0) FROM responses", [], |r| {
                    r.get(0)
                })?;
        let today_start = day_start(now());
        if latest != self.samples.through || self.hourly["start"] != today_start {
            // A missing optional chart must not stop collection.
            self.hourly =
                json!({"start":today_start,"rows":db::hourly_usage(&self.db,today_start).ok()});
        }
        if latest != self.samples.through {
            self.limits = db::update_samples(&self.db, &mut self.samples)?;
            self.costs = db::daily_prices(&self.db)?;
        }
        let (live, recent) = db::recent(&self.db, &self.limits, &self.directory)?;
        let p = &self.progress;
        let ready = discovered && remaining == 0 && p.failed.is_empty();
        let today: u64 = self.db.query_row(
            "SELECT count(*) FROM responses WHERE at>=?",
            [day_start(now())],
            |r| r.get(0),
        )?;
        let stats = json!({"bytesRead":p.bytes,"lines":p.lines,"malformed":p.malformed,"oversized":p.oversized,
            "records":p.added,"lastEvent":p.last_event,"files":p.files.len(),"compressedFiles":p.files.keys().filter(|k|k.extension().is_some_and(|e|e=="zst")).count(),
            "errors":p.errors,"startedAt":p.started,"paused":app.paused.load(Ordering::Relaxed),"backlog":remaining,"discovered":discovered,
            "scanning":!discovered,"busy":remaining>0,"failedFiles":p.failed.len(),"unresolvedParents":p.parents.difference(&p.known).count(),
            "sourceReady":ready,"todayCount":today,"databaseBytes":fs::metadata(app.cfg.db())?.len(),
            "error":(!p.failed.is_empty()).then_some("部分本机日志暂时无法读取，后台将重试。")});
        let view = Snapshot {
            summary: Value::Null,
            live,
            recent,
            stats,
            ready,
            quota: self.quota.status(),
            forecast: self.quota.forecast.clone(),
            agents: self.directory.clone(),
            limits: self.limits.clone(),
            last_changed: self.last_changed,
            costs: self.costs.clone(),
            hourly: self.hourly.clone(),
            pending: self.price_revision == usize::MAX,
        };
        *app.snapshot.write().unwrap() = Arc::new(view);
        Ok(())
    }
}
fn enqueue(file: PathBuf, queue: &mut VecDeque<PathBuf>, seen: &mut HashSet<PathBuf>) {
    if is_log(&file) && seen.insert(file.clone()) {
        if file.extension().is_some_and(|v| v == "zst") {
            queue.push_back(file);
        } else {
            queue.push_front(file);
        }
    }
}

pub fn run(app: &App) -> Result<()> {
    let mut collector = Collector::new(app)?;
    collector.publish(app, 0, false)?;
    let directories = [
        app.cfg.home.join("sessions"),
        app.cfg.home.join("archived_sessions"),
    ];
    let (tx, rx) = mpsc::sync_channel(2048);
    let mut watcher = notify::recommended_watcher(move |result: notify::Result<notify::Event>| {
        if let Ok(event) = result
            && !matches!(event.kind, EventKind::Access(_))
        {
            for p in event.paths {
                if is_log(&p) {
                    let _ = tx.try_send(p);
                }
            }
        }
    })
    .ok();
    let mut queue = VecDeque::new();
    let mut seen = HashSet::new();
    let mut ids = HashMap::new();
    let mut scan_at = Instant::now();
    let mut publish_at = Instant::now();
    let mut paused = false;
    let mut watched = HashSet::new();
    while !app.closing.load(Ordering::Relaxed) {
        let active_pause = app.paused.load(Ordering::Relaxed);
        if active_pause != paused {
            paused = active_pause;
            publish_at = Instant::now();
            if !paused {
                scan_at = Instant::now();
            }
        }
        let versions = app.prices.lock().unwrap().versions.clone();
        if collector.price_revision != versions.len() {
            if collector.price_revision != usize::MAX {
                db::normalize_codex_costs(&collector.db, &versions)?;
            }
            db::backfill(&collector.db, &versions)?;
            collector.price_revision = versions.len();
            collector.hourly = Value::Null;
            collector.costs = db::daily_prices(&collector.db)?;
            publish_at = Instant::now();
        }
        if !paused && Instant::now() >= scan_at {
            let mut files = vec![];
            for dir in &directories {
                if !watched.contains(dir)
                    && let Some(w) = watcher.as_mut()
                    && w.watch(dir, RecursiveMode::Recursive).is_ok()
                {
                    watched.insert(dir.clone());
                }
                paths(dir, &mut files);
            }
            let cutoff = day_start(now()) - 29 * DAY;
            collector.progress.failed.retain(|p| p.is_file());
            for file in files {
                if let Some(name) = file.file_name().and_then(|v| v.to_str()) {
                    let stem = name.trim_end_matches(".zst").trim_end_matches(".jsonl");
                    if let Some(id) = stem.get(stem.len().saturating_sub(36)..)
                        && valid_id(id, 36)
                    {
                        ids.insert(id.to_owned(), file.clone());
                    }
                }
                if fs::metadata(&file).is_ok_and(|m| {
                    stamp(&m) / 1_000_000 >= cutoff as u128
                        && collector.progress.files.get(&file) != Some(&(m.len(), stamp(&m)))
                }) {
                    enqueue(file, &mut queue, &mut seen);
                }
            }
            scan_at = Instant::now() + Duration::from_secs(if watched.is_empty() { 4 } else { 60 });
        }
        for file in rx.try_iter() {
            enqueue(file, &mut queue, &mut seen);
        }
        if !paused {
            let started = Instant::now();
            while let Some(file) = queue.pop_front() {
                seen.remove(&file);
                if file.is_file() {
                    if collector.process(&file, &versions).is_err() {
                        collector.progress.failed.insert(file.clone());
                        collector.progress.errors += 1;
                        scan_at = scan_at.min(Instant::now() + Duration::from_secs(4));
                    } else {
                        collector.progress.failed.remove(&file);
                    }
                } else {
                    collector.progress.failed.remove(&file);
                    collector.progress.files.remove(&file);
                }
                if started.elapsed() >= Duration::from_millis(40) {
                    break;
                }
            }
            if queue.is_empty() {
                for id in collector
                    .progress
                    .parents
                    .difference(&collector.progress.known)
                {
                    if let Some(file) = ids.get(id)
                        && !collector.progress.files.contains_key(file)
                        && !collector.progress.failed.contains(file)
                    {
                        enqueue(file.clone(), &mut queue, &mut seen);
                    }
                }
            }
        }
        if Instant::now() >= publish_at {
            collector
                .publish(app, queue.len(), true)
                .context("could not publish dashboard snapshot")?;
            publish_at =
                Instant::now() + Duration::from_millis(if queue.is_empty() { 2000 } else { 500 });
        }
        if queue.is_empty() || paused {
            if let Ok(file) = rx.recv_timeout(Duration::from_millis(200)) {
                enqueue(file, &mut queue, &mut seen);
            }
        } else {
            std::thread::sleep(Duration::from_millis(3));
        }
    }
    Ok(())
}
