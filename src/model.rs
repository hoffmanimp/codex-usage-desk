use anyhow::{Context, Result};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    fs,
    io::Write,
    path::{Path, PathBuf},
};

pub const DAY: i64 = 86_400_000;
pub fn now() -> i64 {
    Utc::now().timestamp_millis()
}
pub fn day_start(ms: i64) -> i64 {
    (ms + 28_800_000).div_euclid(DAY) * DAY - 28_800_000
}
pub fn day(ms: i64) -> String {
    DateTime::from_timestamp_millis(ms + 28_800_000)
        .unwrap_or_default()
        .format("%Y-%m-%d")
        .to_string()
}
pub fn time(value: &Value) -> Option<i64> {
    value.as_i64().or_else(|| {
        DateTime::parse_from_rfc3339(value.as_str()?)
            .ok()
            .map(|d| d.timestamp_millis())
    })
}
pub fn text(v: &Value) -> &str {
    v.as_str().unwrap_or_default()
}
pub fn valid_id(s: &str, limit: usize) -> bool {
    !s.is_empty()
        && s.len() <= limit
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_.:-".contains(&b))
}
pub fn digest(bytes: impl AsRef<[u8]>) -> String {
    format!("{:x}", Sha256::digest(bytes))
}
pub fn read_json(path: &Path) -> Result<Value> {
    Ok(serde_json::from_reader(std::io::BufReader::new(
        fs::File::open(path)?,
    ))?)
}
pub fn save(path: &Path, bytes: &[u8]) -> Result<()> {
    let mut temp = tempfile::NamedTempFile::new_in(path.parent().context("invalid destination")?)?;
    temp.write_all(bytes)?;
    temp.as_file().sync_all()?;
    temp.persist(path)?;
    Ok(())
}
pub fn save_json(path: &Path, value: &Value) -> Result<()> {
    save(path, &serde_json::to_vec(value)?)
}

#[derive(Clone)]
pub struct Config {
    pub root: PathBuf,
    pub home: PathBuf,
    pub state: PathBuf,
    pub port: u16,
}
impl Config {
    pub fn db(&self) -> PathBuf {
        self.state.join("timing.sqlite")
    }
}

#[derive(Debug, Default, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Record {
    pub id: String,
    pub thread: String,
    pub at: i64,
    pub input: u64,
    pub cached: u64,
    pub output: u64,
    #[serde(default)]
    pub kind: String,
    #[serde(default)]
    pub turn: String,
    #[serde(default)]
    pub project: String,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub tier: String,
    pub requested_at: Option<i64>,
    pub written: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cache_write_ttl: Option<String>,
    #[serde(default)]
    pub reasoning: u64,
    #[serde(default)]
    pub total: u64,
    pub duration: Option<i64>,
    pub stream: Option<i64>,
    #[serde(default)]
    pub timing_version: u32,
    pub stream_reason: Option<String>,
    pub first_delay: Option<i64>,
    #[serde(default)]
    pub timing_basis: String,
}
impl Record {
    pub fn valid(&self) -> bool {
        valid_id(&self.thread, 160)
            && self.at >= 0
            && self.input <= 9_007_199_254_740_991
            && self.output <= 9_007_199_254_740_991
            && self.cached <= self.input
            && self.written.unwrap_or_default() <= self.input - self.cached
    }
}
#[derive(Default, Clone)]
pub struct Limits(HashMap<(String, String), [f64; 2]>);
#[derive(Default)]
pub struct Samples {
    groups: HashMap<(String, String), [std::collections::VecDeque<f64>; 2]>,
    pub through: i64,
}

// Some Codex builds timestamp only the final delivery burst. Test the
// individual clocks *before* admitting rates to the model/tier baseline.
// A whole run of batched responses must not train the filter to accept itself.
fn invalid_clocks(r: &Record) -> [bool; 2] {
    let out = r.output as f64;
    let duration = r.duration.filter(|&v| v > 0);
    let bad_total = r
        .duration
        .is_some_and(|d| d <= 0 || (d < 50 && out > d as f64));
    let bad_stream = r.stream.is_some_and(|s| {
        if s <= 0 {
            return true;
        }
        let tail = s as f64;
        let Some(d) = duration else {
            return r.timing_version == 2 && s < 2500 && out > tail;
        };
        s>d || (bad_total && out>tail)
            || (d as f64>16.*tail && out>tail)
            // Inferred Codex item times are weaker evidence than explicit
            // stream clocks. Require a short tail, delay and high rate together.
            || (r.timing_version==2 && s<2500 && d as f64>=8.*tail && out>0.2*tail)
    });
    [bad_stream, bad_total]
}
impl Samples {
    pub fn add(&mut self, r: &Record) {
        if r.output == 0 {
            return;
        }
        let group = self
            .groups
            .entry((r.model.clone(), r.tier.clone()))
            .or_default();
        for ((v, ms), invalid) in group
            .iter_mut()
            .zip([r.stream, r.duration])
            .zip(invalid_clocks(r))
        {
            if let Some(t) = ms.filter(|_| !invalid) {
                if v.len() == 512 {
                    v.pop_front();
                }
                v.push_back(r.output as f64 / t as f64);
            }
        }
    }
    pub fn limits(&self) -> Limits {
        let mut out = Limits::default();
        for (name, g) in &self.groups {
            let mut limits = [f64::INFINITY; 2];
            for (dest, q) in limits.iter_mut().zip(g) {
                if q.len() >= 8 {
                    let mut copy: Vec<_> = q.iter().copied().collect();
                    copy.sort_unstable_by(f64::total_cmp);
                    *dest = 4.0 * copy[(copy.len() - 1) * 3 / 4];
                }
            }
            out.0.insert(name.clone(), limits);
        }
        out
    }
}
impl Limits {
    // Apply to a transient copy only. Neither clock affects tokens or costs.
    pub fn screen(&self, r: &mut Record) -> bool {
        let [stream_limit, duration_limit] = self
            .0
            .get(&(r.model.clone(), r.tier.clone()))
            .copied()
            .unwrap_or([f64::INFINITY; 2]);
        let out = r.output as f64;
        let [tail, total] = invalid_clocks(r);
        let bad_duration = total || r.duration.is_some_and(|d| out / d as f64 > duration_limit);
        let bad_stream = tail || r.stream.is_some_and(|s| out / s as f64 > stream_limit);
        if bad_duration {
            r.duration = None;
            r.timing_basis = "timing_outlier".into();
        }
        if bad_stream {
            r.stream = None;
            r.stream_reason = Some("timing_outlier".into());
        }
        if bad_duration || bad_stream {
            r.first_delay = None;
        }
        bad_duration || bad_stream
    }
}
pub fn ratio(n: u64, d: u64) -> Option<f64> {
    if d > 0 {
        Some(n as f64 / d as f64)
    } else {
        None
    }
}
pub fn speed(records: &[Record], at: i64, seconds: i64) -> Value {
    let mut points = Vec::new();
    let mut generation = Vec::new();
    let mut timed = 0;
    let (mut paired, mut paired_output, mut paired_stream, mut paired_elapsed) =
        (0, 0u64, 0u64, 0u64);
    let (
        mut stream_ms,
        mut stream_tokens,
        mut total_ms,
        mut total_tokens,
        mut output,
        mut excluded,
    ) = (0, 0, 0, 0, 0, 0);
    for r in records
        .iter()
        .filter(|r| r.at > at - seconds * 1000 && r.at <= at)
    {
        output += r.output;
        if r.timing_basis == "timing_outlier"
            || r.stream_reason.as_deref() == Some("timing_outlier")
        {
            excluded += 1;
        }
        let rate = |ms: Option<i64>| {
            ms.filter(|v| *v > 0)
                .map(|t| r.output as f64 * 1000.0 / t as f64)
        };
        if r.output > 0 {
            if let Some(v) = rate(r.stream) {
                generation.push(v);
                stream_ms += r.stream.unwrap() as u64;
                stream_tokens += r.output;
            }
            if let Some(ms) = r.duration.filter(|&d| d > 0) {
                if let Some(stream) = r.stream.filter(|&s| s > 0 && s <= ms) {
                    paired += 1;
                    paired_output += r.output;
                    paired_stream += stream as u64;
                    paired_elapsed += ms as u64;
                }
                timed += 1;
                total_ms += ms as u64;
                total_tokens += r.output;
            }
        }
        points.push(json!({"at":r.at,"effective":rate(r.duration),"generation":rate(r.stream),"output":r.output}));
    }
    generation.sort_unstable_by(f64::total_cmp);
    json!({"seconds":seconds,"count":points.len(),"timedCount":timed,"streamCount":generation.len(),"outlierCount":excluded,
        "pairedCount":paired,"overallEffective":ratio(total_tokens,total_ms).map(|v|v*1000.0),
        "effective":ratio(paired_output,paired_elapsed).or_else(||ratio(total_tokens,total_ms)).map(|v|v*1000.0),
        "generation":ratio(paired_output,paired_stream).or_else(||ratio(stream_tokens,stream_ms)).map(|v|v*1000.0),
        "median":generation.get(generation.len().saturating_sub(1)/2),"throughput":output as f64/seconds as f64,"tokens":output,"points":points})
}

pub fn overview(
    snapshot: &Value,
    costs: &[Value],
    days: i64,
    at: i64,
    incomplete: bool,
    pending: bool,
) -> Value {
    let from = day(day_start(at) - (days - 1) * DAY);
    let through = day(at);
    let inside = |v: &&Value| {
        let date = text(&v["date"]);
        date >= from.as_str() && date <= through.as_str()
    };
    let daily: Vec<_> = snapshot["daily"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(inside)
        .collect();
    let prices: Vec<_> = costs.iter().filter(inside).collect();
    let sum = |key: &str| {
        daily
            .iter()
            .map(|v| v[key].as_u64().unwrap_or_default())
            .sum::<u64>()
    };
    let input = sum("inputTokens");
    let cached = sum("cacheReadTokens");
    let written = sum("cacheCreationTokens");
    let amount: Option<f64> = prices
        .iter()
        .filter_map(|v| v["amount"].as_f64())
        .reduce(|a, b| a + b);
    let cached_amount: Option<f64> = prices
        .iter()
        .filter(|v| v["priced"].as_u64().unwrap_or_default() > 0)
        .map(|v| v["cachedAmount"].as_f64())
        .sum();
    let total = json!({"input":input,"cached":cached,"written":written,"output":sum("outputTokens"),"reasoning":sum("reasoningOutputTokens"),
        "tokens":sum("totalTokens"),"cost":amount,"cacheRate":ratio(cached,input+cached+written)});
    let mut models: Vec<Value> = Vec::new();
    for d in &daily {
        if let Some(items) = d["models"].as_object() {
            for (name, v) in items {
                let ix = models
                    .iter()
                    .position(|m| m["name"] == *name)
                    .unwrap_or_else(|| {
                        models.push(json!({"name":name,"fallback":false}));
                        models.len() - 1
                    });
                let model = &mut models[ix];
                for (dest, source) in [
                    ("input", "inputTokens"),
                    ("cached", "cacheReadTokens"),
                    ("written", "cacheCreationTokens"),
                    ("output", "outputTokens"),
                    ("tokens", "totalTokens"),
                ] {
                    model[dest] = json!(
                        model[dest].as_u64().unwrap_or_default()
                            + v[source].as_u64().unwrap_or_default()
                    );
                }
                if v["isFallback"] == true {
                    model["fallback"] = json!(true);
                }
            }
        }
    }
    models.sort_by_key(|v| std::cmp::Reverse(v["tokens"].as_u64()));
    let covered = snapshot["capturedAt"]
        .as_i64()
        .map(day)
        .unwrap_or_else(|| through.clone())
        >= from;
    let sum_price = |k: &str| prices.iter().filter_map(|v| v[k].as_u64()).sum::<u64>();
    let priced = sum_price("priced");
    let records = sum_price("records");
    json!({"history":{"days":days,"from":from,"through":through,"available":!snapshot.is_null()&&covered,
        "incomplete":incomplete||(!snapshot.is_null()&&!covered),"total":total,"daily":daily,"models":models},
        "versionedCost":{"daily":prices,"priced":priced,"records":records,"unpriced":records.saturating_sub(priced),
        "amount":amount,"cachedAmount":(priced>0).then_some(cached_amount),"assumed":sum_price("assumed"),"pending":pending}})
}
