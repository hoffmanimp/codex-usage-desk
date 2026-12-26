use crate::forecast::Series;
use crate::model::{DAY, now, text, valid_id};
use anyhow::Result;
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::sync::Arc;

fn limit(v: &Value, raw: bool) -> Value {
    let field = |a: &str, b: &str| v[if raw { a } else { b }].as_f64();
    let Some(used) = field("used_percent", "usedPercent") else {
        return Value::Null;
    };
    let minutes = field("window_minutes", "minutes")
        .or_else(|| v["window_duration_mins"].as_f64())
        .or_else(|| v["windowDurationMins"].as_f64())
        .filter(|v| *v > 0.);
    let reset = field("resets_at", "resetAt")
        .or_else(|| v["resetsAt"].as_f64())
        .filter(|v| *v > 0. && *v < 8.64e12);
    json!({"usedPercent":used.clamp(0.,100.),"minutes":minutes,"resetAt":reset})
}
pub fn event(v: &Value, at: i64, raw: bool) -> Option<Value> {
    if at <= 0 {
        return None;
    }
    let primary = limit(&v["primary"], raw);
    let secondary = limit(&v["secondary"], raw);
    if primary.is_null() && secondary.is_null() {
        return None;
    }
    let id = text(&v[if raw { "limit_id" } else { "limitId" }]);
    let name =
        text(&v[if raw { "limit_name" } else { "limitName" }]).replace(char::is_control, " ");
    let name: String = name.trim().chars().take(80).collect();
    Some(
        json!({"kind":"quota","time":at,"limitId":if valid_id(id,120){id}else{"unidentified"},
        "limitName":(!name.is_empty()).then_some(name),"primary":primary,"secondary":secondary}),
    )
}
fn same(a: &Value, b: &Value) -> bool {
    ["primary", "secondary", "limitName"]
        .iter()
        .all(|k| a[k] == b[k])
}
fn stamp(q: &Value) -> i64 {
    q["time"].as_i64().unwrap_or_default()
}

const SLOTS: [&str; 2] = ["primary", "secondary"];
fn observed(q: &Value, w: &Value) -> i64 {
    w["observedAt"].as_i64().unwrap_or_else(|| stamp(q))
}

// Both windows must be fresh in the same log bucket. A carried reading
// keeps its own timestamp even if a weekly update just arrived.
pub fn fresh_until(status: &Value, id: &str, at: i64, interval: i64) -> Option<i64> {
    let q = status["buckets"]
        .as_array()?
        .iter()
        .find(|b| b["limitId"] == id)?;
    let mut until = at + interval;
    for minutes in [300., 10080.] {
        let w = SLOTS
            .iter()
            .map(|&slot| &q[slot])
            .find(|w| w["minutes"].as_f64() == Some(minutes))?;
        let seen = observed(q, w);
        if !(0.0..=100.0).contains(&w["usedPercent"].as_f64()?) || seen <= 0 || seen > at {
            return None;
        }
        until = until.min(seen + interval);
        if let Some(reset) = w["resetAt"].as_f64() {
            until = until.min((reset * 1000.) as i64);
        }
    }
    (until > at).then_some(until)
}

// A weekly-only update can move the week into the primary slot. Match
// durations, never slot names. Retain the original time on a carried reading.
fn merge_windows(current: &mut Value, other: &Value) {
    if current["limitId"] != other["limitId"] || current["limitId"] == "unidentified" {
        return;
    }
    for slot in SLOTS {
        let source = &other[slot];
        let Some(mins @ (300. | 10080.)) = source["minutes"].as_f64() else {
            continue;
        };
        let at = observed(other, source);
        let age = stamp(current) - at;
        if age < 0
            || age >= (mins as i64) * 60_000
            || source["resetAt"]
                .as_f64()
                .is_some_and(|reset| reset * 1000. <= stamp(current) as f64)
        {
            continue;
        }
        let by_duration = |n| {
            SLOTS
                .into_iter()
                .find(|k| current[*k]["minutes"].as_f64() == Some(n))
        };
        let target = by_duration(mins).or_else(|| {
            by_duration(if mins == 300. { 10080. } else { 300. })?;
            SLOTS.into_iter().find(|k| current[*k].is_null())
        });
        let Some(key) = target else { continue };
        if !current[key].is_null() && observed(current, &current[key]) >= at {
            continue;
        }
        current[key] = source.clone();
        if age > 0 {
            current[key]["observedAt"] = json!(at);
        }
    }
}

// Never turn an earlier reading into a new point on the history chart.
fn observation(q: &Value) -> Value {
    let mut raw = q.clone();
    for k in SLOTS {
        if !raw[k]["observedAt"].is_null() {
            raw[k] = Value::Null;
        }
    }
    raw
}

// Older versions cached the entire last event. On upgrade, look only at the
// active five-hour range of this bucket's existing numeric observations.
fn previous_short(db: &Connection, q: &Value) -> Option<Value> {
    let id = text(&q["limitId"]);
    if id == "unidentified"
        || !SLOTS
            .iter()
            .any(|k| q[*k]["minutes"].as_f64() == Some(10080.))
        || !SLOTS.iter().any(|k| q[*k].is_null())
    {
        return None;
    }
    let (at, data): (i64, String) = db
        .query_row(
            "SELECT at,data FROM quota_observations WHERE bucket=? AND at>? AND at<?
         AND json_valid(data) AND (json_extract(data,'$.primary.minutes')=300
         OR json_extract(data,'$.secondary.minutes')=300) ORDER BY at DESC LIMIT 1",
            params![id, now() - 300 * 60_000, stamp(q)],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .ok()?;
    let raw = serde_json::from_str(&data).ok()?;
    event(&raw, at, false)
}

// Allowlist the same numeric fields as the log path. Drop all account details,
// credit identifiers and unrelated response fields before leaving the RPC.
pub fn account_windows(result: &Value, at: i64) -> Vec<Value> {
    let mut buckets = BTreeMap::new();
    if let Some(map) = result["rateLimitsByLimitId"].as_object() {
        for (id, v) in map.iter().take(32) {
            if valid_id(id, 120)
                && (v["limitId"].is_null() || v["limitId"] == *id)
                && let Some(mut q) = event(v, at, false)
            {
                q["limitId"] = json!(id);
                buckets.insert(id.clone(), q);
            }
        }
    }
    if let Some(mut single) = event(&result["rateLimits"], at, false) {
        if result["rateLimits"]["limitId"].is_null() {
            single["limitId"] = json!("codex");
        }
        buckets
            .entry(text(&single["limitId"]).to_owned())
            .and_modify(|q| merge_windows(q, &single))
            .or_insert(single);
    }
    buckets
        .into_values()
        .map(|mut q| {
            q["account"] = json!(true);
            q
        })
        .collect()
}

// Account readings live in memory only. Log history always uses the original
// snapshot, even while the dashboard displays a newer account reading.
pub fn display(status: &Value, account: &[Value]) -> Value {
    let mut out = if status.is_object() {
        status.clone()
    } else {
        json!({"buckets":[]})
    };
    let Some(buckets) = out["buckets"].as_array_mut() else {
        return out;
    };
    for q in account {
        if let Some(log) = buckets.iter_mut().find(|b| b["limitId"] == q["limitId"]) {
            if stamp(q) >= stamp(log) {
                let mut current = q.clone();
                merge_windows(&mut current, log);
                *log = current;
            } else {
                merge_windows(log, q);
                log["checked"] = json!(true);
            }
        } else {
            buckets.push(q.clone());
        }
    }
    buckets.sort_by_key(|q| (std::cmp::Reverse(stamp(q)), q["limitId"] != "codex"));
    out
}

pub struct Quota {
    pub forecast: Arc<Series>,
    pub started: i64,
    latest: BTreeMap<String, Value>,
    persisted: BTreeMap<String, Value>,
    error: bool,
    prune_after: i64,
}
impl Quota {
    pub fn load(db: &Connection) -> Self {
        let read = |key: &str| -> Option<Value> {
            let data: String = db
                .query_row("SELECT value FROM meta WHERE key=?", [key], |r| r.get(0))
                .optional()
                .ok()??;
            serde_json::from_str(&data).ok()
        };
        let mut q = Self {
            forecast: Arc::new(Series::load(db, now()).unwrap_or_default()),
            started: now(),
            latest: BTreeMap::new(),
            persisted: BTreeMap::new(),
            error: false,
            prune_after: 0,
        };
        if let Some(v) = read("quota-history-state").filter(|v| v["version"] == 1) {
            q.started = v["startedAt"]
                .as_i64()
                .filter(|t| *t > 0)
                .unwrap_or(q.started);
            for row in v["buckets"].as_array().into_iter().flatten().take(32) {
                if let Some(mut v) = event(row, stamp(row), false) {
                    for k in SLOTS {
                        if !v[k].is_null()
                            && let Some(at) = row[k]["observedAt"].as_i64()
                            && at > 0
                            && at < stamp(row)
                        {
                            v[k]["observedAt"] = json!(at);
                        }
                    }
                    let id = text(&v["limitId"]).to_owned();
                    q.persisted.insert(id.clone(), observation(&v));
                    q.latest.insert(id, v);
                }
            }
        } else if let Some(v) = read("quota").and_then(|x| event(&x, stamp(&x), false)) {
            q.latest.insert(text(&v["limitId"]).to_owned(), v.clone());
            q.error = q.persist(db, &[v]).is_err();
        }
        for v in q.latest.values_mut() {
            if let Some(old) = previous_short(db, v) {
                merge_windows(v, &old);
            }
        }
        q
    }
    pub fn status(&self) -> Value {
        let mut buckets = self.latest.values().collect::<Vec<_>>();
        buckets.sort_by_key(|v| std::cmp::Reverse(stamp(v)));
        json!({"startedAt":self.started,"error":self.error.then_some("history_unavailable"),"buckets":buckets})
    }
    // Quota persistence runs after the usage transaction. A damaged optional
    // history table cannot roll back response IDs or their frozen amounts.
    pub fn ingest(&mut self, db: &Connection, mut events: Vec<Value>) {
        events.sort_by_key(stamp);
        let mut pending = self.persisted.clone();
        let mut points = Vec::new();
        let mut changed = false;
        for mut q in events {
            let key = text(&q["limitId"]).to_string();
            let at = stamp(&q);
            if at > now() + 60000 {
                continue;
            }
            // On first indexing, show an active window without backfilling
            // history from sessions that predate the dashboard.
            if at < self.started {
                for k in SLOTS {
                    let active = q[k]["resetAt"]
                        .as_f64()
                        .is_some_and(|s| s * 1000. > self.started as f64)
                        && q[k]["minutes"]
                            .as_f64()
                            .is_some_and(|m| ((self.started - at) as f64) < m * 60_000.);
                    if !active {
                        q[k] = Value::Null;
                    }
                }
                if q["primary"].is_null() && q["secondary"].is_null() {
                    continue;
                }
            }
            if let Some(old) = self.latest.get_mut(&key) {
                if stamp(old) >= at {
                    let before = old.clone();
                    merge_windows(old, &q);
                    changed |= before != *old;
                    continue;
                }
                merge_windows(&mut q, old);
            }
            self.latest.insert(key.clone(), q.clone());
            if at < self.started {
                changed = true;
                continue;
            }
            let q = observation(&q);
            if pending
                .get(&key)
                .is_none_or(|old| !same(old, &q) || at - stamp(old) >= 60_000)
            {
                pending.insert(key, q.clone());
                points.push(q);
            }
        }
        if changed || !points.is_empty() {
            self.error = self.persist(db, &points).is_err();
        }
    }
    fn persist(&mut self, db: &Connection, points: &[Value]) -> Result<()> {
        let at = now();
        let mut pending = self.persisted.clone();
        let tx = db.unchecked_transaction()?;
        for q in points {
            let key = text(&q["limitId"]);
            if stamp(q) >= at - 30 * DAY {
                tx.execute(
                    "INSERT OR IGNORE INTO quota_observations VALUES(?,?,?)",
                    params![key, stamp(q), q.to_string()],
                )?;
            }
            pending.insert(key.into(), q.clone());
        }
        let state = json!({"version":1,"startedAt":self.started,"buckets":self.latest.values().collect::<Vec<_>>()});
        tx.execute(
            "INSERT OR REPLACE INTO meta VALUES('quota-history-state',?)",
            [state.to_string()],
        )?;
        if let Some(q) = self.latest.values().max_by_key(|q| stamp(q)) {
            tx.execute(
                "INSERT OR REPLACE INTO meta VALUES('quota',?)",
                [q.to_string()],
            )?;
        }
        if at >= self.prune_after {
            tx.execute("DELETE FROM quota_observations WHERE at<?", [at - 30 * DAY])?;
        }
        tx.commit()?;
        for q in points {
            Arc::make_mut(&mut self.forecast).add(q, stamp(q));
        }
        self.persisted = pending;
        if at >= self.prune_after {
            self.prune_after = at + 3_600_000;
        }
        Ok(())
    }
}
pub fn history(db: &Connection, status: &Value, bucket: &str, days: i64) -> Result<Value> {
    let at = now();
    let from = at - days * DAY;
    let mut q=db.prepare("SELECT at,data FROM quota_observations WHERE bucket=? AND at>=? AND at<=? ORDER BY at LIMIT 100001")?;
    let mut stmt = q.query(params![bucket, from, at])?;
    let mut count = 0;
    let mut last = from - 1;
    let mut points = std::collections::VecDeque::<Value>::new();
    let mut truncated = false;
    let mut add = |mut q: Value| {
        let t = stamp(&q);
        if let Some(prev) = points
            .back_mut()
            .filter(|p| same(p, &q) && t - p["lastAt"].as_i64().unwrap_or(0) <= 900_000)
        {
            prev["lastAt"] = json!(t);
        } else {
            q["lastAt"] = json!(t);
            points.push_back(q);
        }
        if points.len() > 2000 {
            points.pop_front();
            truncated = true;
        }
    };
    while let Some(r) = stmt.next()? {
        last = r.get(0)?;
        count += 1;
        anyhow::ensure!(count <= 100000, "query_budget");
        let raw: Value = serde_json::from_str(&r.get::<_, String>(1)?)?;
        if let Some(q) = event(&raw, last, false) {
            add(q);
        }
    }
    if let Some(q) = status["buckets"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|q| {
            q["limitId"] == bucket
                && stamp(q) >= status["startedAt"].as_i64().unwrap_or(0)
                && stamp(q) > last
                && stamp(q) <= at
        })
    {
        add(observation(q));
    }
    Ok(
        json!({"bucket":bucket,"days":days,"from":from,"through":at,"capturedAt":at,"startedAt":status["startedAt"],
        "observations":count,"points":points,"truncated":truncated}),
    )
}
