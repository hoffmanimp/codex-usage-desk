use crate::model::{DAY, now, text, valid_id};
use anyhow::Result;
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};
use std::collections::BTreeMap;

fn limit(v: &Value, raw: bool) -> Value {
    let field = |a: &str, b: &str| v[if raw { a } else { b }].as_f64();
    let Some(used) = field("used_percent", "usedPercent") else {
        return Value::Null;
    };
    let minutes = field("window_minutes", "minutes").filter(|v| *v > 0.);
    let reset = field("resets_at", "resetAt").filter(|v| *v > 0. && *v < 8.64e12);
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

pub struct Quota {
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
                if let Some(v) = event(row, stamp(row), false) {
                    q.latest.insert(text(&v["limitId"]).to_owned(), v);
                }
            }
            q.persisted = q.latest.clone();
        } else if let Some(v) = read("quota").and_then(|x| event(&x, stamp(&x), false)) {
            q.latest.insert(text(&v["limitId"]).to_owned(), v.clone());
            q.error = q.persist(db, &[v]).is_err();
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
        for q in events {
            let key = text(&q["limitId"]).to_string();
            let at = stamp(&q);
            if at < self.started
                || at > now() + 60000
                || self.latest.get(&key).is_some_and(|old| stamp(old) >= at)
            {
                continue;
            }
            self.latest.insert(key.clone(), q.clone());
            if pending
                .get(&key)
                .is_none_or(|old| !same(old, &q) || at - stamp(old) >= 60_000)
            {
                pending.insert(key, q.clone());
                points.push(q);
            }
        }
        if !points.is_empty() {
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
        let state = json!({"version":1,"startedAt":self.started,"buckets":pending.values().collect::<Vec<_>>()});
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
        .find(|q| q["limitId"] == bucket && stamp(q) > last && stamp(q) <= at)
    {
        add(q.clone());
    }
    Ok(
        json!({"bucket":bucket,"days":days,"from":from,"through":at,"capturedAt":at,"startedAt":status["startedAt"],
        "observations":count,"points":points,"truncated":truncated}),
    )
}
