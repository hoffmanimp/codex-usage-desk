use crate::model::{Config, DAY, Limits, Record, Samples, day_start, now, text, valid_id};
use crate::pricing::{self, Versions};
use anyhow::Result;
use rusqlite::{Connection, OpenFlags, OptionalExtension, params};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, HashMap},
    path::Path,
    time::Duration,
};

pub fn readonly(file: &Path) -> Result<Connection> {
    let db = Connection::open_with_flags(
        file,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    db.busy_timeout(Duration::from_millis(500))?;
    Ok(db)
}
pub fn open(cfg: &Config) -> Result<Connection> {
    let db = Connection::open(cfg.db())?;
    db.busy_timeout(Duration::from_secs(3))?;
    db.execute_batch("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA cache_size=-4096;
      CREATE TABLE IF NOT EXISTS files(path TEXT PRIMARY KEY,offset INTEGER,state TEXT);
      CREATE TABLE IF NOT EXISTS responses(id TEXT PRIMARY KEY,at INTEGER,data TEXT);
      CREATE INDEX IF NOT EXISTS response_time ON responses(at);
      CREATE TABLE IF NOT EXISTS charges(id TEXT PRIMARY KEY,at INTEGER,amount REAL,data TEXT);
      CREATE INDEX IF NOT EXISTS charge_time ON charges(at);
      CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY,value TEXT);
      CREATE TABLE IF NOT EXISTS session_agents(id TEXT PRIMARY KEY,parent_id TEXT,data TEXT);
      CREATE INDEX IF NOT EXISTS session_agent_parent ON session_agents(parent_id);
      CREATE TABLE IF NOT EXISTS quota_observations(bucket TEXT,at INTEGER,data TEXT,PRIMARY KEY(bucket,at));
      CREATE INDEX IF NOT EXISTS quota_observation_time ON quota_observations(at);")?;
    Ok(db)
}

pub fn charge(db: &Connection, r: &Record, versions: &Versions) -> Result<()> {
    let c = pricing::quote(r, versions);
    db.prepare_cached("INSERT INTO charges VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET amount=excluded.amount,data=excluded.data WHERE charges.amount IS NULL AND charges.data<>excluded.data")?
        .execute(params![r.id,r.at,c["amount"].as_f64(),c.to_string()])?;
    Ok(())
}
pub fn insert(db: &Connection, r: &Record, versions: &Versions) -> Result<bool> {
    let added = db
        .prepare_cached("INSERT OR IGNORE INTO responses VALUES(?,?,?)")?
        .execute(params![r.id, r.at, serde_json::to_string(r)?])?;
    if added > 0 {
        charge(db, r, versions)?;
    }
    Ok(added > 0)
}
// Only the Codex collector calls this. Upgrade the derived costs in a
// transaction, without changing response records, price versions or usage.
pub fn normalize_codex_costs(db: &Connection, versions: &Versions) -> Result<()> {
    let tx = db.unchecked_transaction()?;
    {
        let mut read = tx.prepare(
            "SELECT rowid,data FROM charges WHERE json_valid(data)
            AND json_extract(data,'$.source') IS NOT 'agent'
            AND json_extract(data,'$.basis') IS NOT 'base'
            AND (amount IS NOT NULL OR json_extract(data,'$.basis')='base_pending')
            ORDER BY rowid",
        )?;
        let mut update = tx.prepare("UPDATE charges SET amount=?1,data=?2 WHERE rowid=?3")?;
        let mut rows = read.query([])?;
        while let Some(row) = rows.next()? {
            let raw = row.get_ref(1)?.as_str()?;
            let mut c: Value = serde_json::from_str(raw)?;
            pricing::normalize_base(&mut c, versions);
            let data = c.to_string();
            if data != raw {
                update.execute(params![c["amount"].as_f64(), data, row.get::<_, i64>(0)?])?;
            }
        }
    }
    tx.commit()?;
    Ok(())
}
pub fn backfill(db: &Connection, versions: &Versions) -> Result<()> {
    // Only absent or unpriced records are eligible. Never replace a frozen price.
    let mut stmt=db.prepare("SELECT r.data FROM responses r LEFT JOIN charges c ON c.id=r.id WHERE c.id IS NULL OR (c.amount IS NULL AND json_extract(c.data,'$.basis') IS NOT 'base_pending')")?;
    let candidates = stmt
        .query_map([], |r| r.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for batch in candidates.chunks(256) {
        let tx = db.unchecked_transaction()?;
        for raw in batch {
            if let Ok(r) = serde_json::from_str::<Record>(raw) {
                charge(&tx, &r, versions)?;
            }
        }
        tx.commit()?;
    }
    Ok(())
}
fn clean(v: &Value, n: usize) -> Option<String> {
    let s = text(v).replace(char::is_control, " ");
    let s = s.trim();
    (!s.is_empty()).then(|| s.chars().take(n).collect())
}
fn unknown(id: &str) -> Value {
    json!({"id":id,"kind":"unknown","parentId":null,"path":null,"nickname":null,"role":null,"depth":null})
}
pub fn ingest_agent(db: &Connection, p: &Value) -> Result<()> {
    let id = p["id"].as_str().unwrap_or(text(&p["thread_id"]));
    if !valid_id(id, 160) {
        return Ok(());
    }
    let source = if let Some(s) = p["source"].as_str() {
        serde_json::from_str(s).unwrap_or_else(|_| p["source"].clone())
    } else {
        p["source"].clone()
    };
    let spawn = &source["subagent"]["thread_spawn"];
    let field = |k: &str| p.get(k).filter(|v| !v.is_null()).unwrap_or(&spawn[k]);
    let parent = field("parent_thread_id")
        .as_str()
        .filter(|s| *s != id && valid_id(s, 160));
    let path = clean(field("agent_path"), 512);
    let child = parent.is_some()
        || !source["subagent"].is_null()
        || source == "subagent"
        || path.as_deref().is_some_and(|s| s != "/root");
    let main = matches!(
        text(&source),
        "cli" | "vscode" | "exec" | "app_server" | "appServer" | "tui"
    ) || path.as_deref() == Some("/root");
    let prev = db
        .prepare_cached("SELECT data FROM session_agents WHERE id=?")?
        .query_row([id], |r| r.get::<_, String>(0))
        .optional()?;
    let mut data = prev
        .as_deref()
        .and_then(|s| serde_json::from_str::<Value>(s).ok())
        .unwrap_or_else(|| unknown(id));
    if child {
        data["kind"] = json!("subagent");
    } else if main && data["kind"] != "subagent" {
        data["kind"] = json!("main");
    }
    for (k, v) in [
        ("parentId", json!(parent)),
        ("path", json!(path)),
        ("nickname", json!(clean(field("agent_nickname"), 160))),
        ("role", json!(clean(field("agent_role"), 160))),
        (
            "depth",
            json!(spawn["depth"].as_u64().filter(|n| *n <= 100)),
        ),
    ] {
        if !v.is_null() {
            data[k] = v;
        }
    }
    let body = data.to_string();
    if prev.as_ref() != Some(&body) {
        db.prepare_cached("INSERT INTO session_agents VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET parent_id=excluded.parent_id,data=excluded.data")?
            .execute(params![id,data["parentId"].as_str(),body])?;
    }
    Ok(())
}

#[derive(Default, Clone)]
pub struct Directory {
    pub meta: HashMap<String, Value>,
    pub titles: HashMap<String, String>,
    pub children: BTreeMap<String, Vec<String>>,
}
impl Directory {
    pub fn load(db: &Connection, titles: HashMap<String, String>) -> Result<Self> {
        let mut result = Self {
            titles,
            ..Self::default()
        };
        let mut stmt = db.prepare("SELECT id,data FROM session_agents ORDER BY id")?;
        let mut rows = stmt.query([])?;
        while let Some(row) = rows.next()? {
            let id: String = row.get(0)?;
            let raw: String = row.get(1)?;
            if let Ok(v) = serde_json::from_str::<Value>(&raw) {
                if let Some(p) = v["parentId"].as_str() {
                    result
                        .children
                        .entry(p.to_owned())
                        .or_default()
                        .push(id.clone());
                }
                result.meta.insert(id, v);
            }
        }
        Ok(result)
    }
    pub fn parent<'a>(&'a self, id: &str) -> Option<&'a str> {
        self.meta.get(id)?["parentId"].as_str()
    }
    pub fn root(&self, id: &str) -> (String, bool) {
        let mut chain = vec![];
        let mut cur = id;
        for _ in 0..100 {
            if let Some(i) = chain.iter().position(|s| *s == cur) {
                return (
                    chain[i..].iter().min().copied().unwrap_or(cur).to_string(),
                    true,
                );
            }
            chain.push(cur);
            let Some(p) = self.parent(cur) else {
                let kind = self
                    .meta
                    .get(cur)
                    .map(|v| text(&v["kind"]))
                    .unwrap_or("unknown");
                return (
                    cur.to_owned(),
                    kind == "subagent" || (chain.len() > 1 && kind == "unknown"),
                );
            };
            cur = p;
        }
        (id.to_string(), true)
    }
    pub fn label(&self, id: &str, project: &str) -> Value {
        let mut a = self.meta.get(id).cloned().unwrap_or_else(|| unknown(id));
        a.as_object_mut().unwrap().shift_remove("id");
        a["childCount"] = json!(self.children.get(id).map_or(0, Vec::len));
        a["parentTitle"] = json!(
            self.parent(id)
                .map(|p| self.titles.get(p).map(String::as_str).unwrap_or(p))
        );
        let nickname = if a["kind"] == "subagent" {
            text(&a["path"])
                .rsplit('/')
                .find(|v| !v.is_empty())
                .unwrap_or("")
        } else {
            ""
        };
        let title = [
            self.titles.get(id).map(String::as_str).unwrap_or(""),
            nickname,
            text(&a["nickname"]),
            project,
            "本地会话",
        ]
        .into_iter()
        .find(|s| !s.is_empty())
        .unwrap();
        json!({"id":id,"title":title,"titleFallback":!self.titles.contains_key(id),"agent":a})
    }
}

// Read only display metadata. Never persist conversation titles in the usage DB.
pub fn titles(db: &Connection, home: &Path) -> Result<HashMap<String, String>> {
    let source = readonly(&home.join("state_5.sqlite"))?;
    source.busy_timeout(Duration::from_millis(25))?;
    let mut cols = source.prepare("PRAGMA table_info(threads)")?;
    let fields = cols
        .query_map([], |r| r.get::<_, String>(1))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let names: Vec<_> = [
        "id",
        "name",
        "title",
        "source",
        "agent_path",
        "agent_nickname",
        "agent_role",
    ]
    .into_iter()
    .filter(|f| fields.iter().any(|v| v == f))
    .collect();
    let mut stmt = source.prepare(&format!(
        "SELECT {} FROM threads WHERE id=?",
        names.join(",")
    ))?;
    let mut edge = source
        .prepare("SELECT parent_thread_id FROM thread_spawn_edges WHERE child_thread_id=?")
        .ok();
    let mut ids=db.prepare("SELECT id FROM session_agents UNION SELECT parent_id FROM session_agents WHERE parent_id IS NOT NULL UNION SELECT DISTINCT json_extract(data,'$.thread') FROM responses WHERE json_valid(data)")?;
    let mut ids = ids
        .query_map([], |r| r.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let mut seen = std::collections::HashSet::new();
    let mut labels = HashMap::new();
    while let Some(id) = ids.pop() {
        if !valid_id(&id, 160) || !seen.insert(id.clone()) {
            continue;
        }
        let mut item = json!({"id":id});
        if let Some(r) = stmt.query([&id])?.next()? {
            for (i, k) in names.iter().enumerate() {
                if let Ok(s) = r.get::<_, String>(i) {
                    item[k] = json!(s);
                }
            }
        }
        if let Some(p) = edge
            .as_mut()
            .and_then(|s| s.query_row([&id], |r| r.get::<_, String>(0)).ok())
        {
            item["parent_thread_id"] = json!(p);
            ids.push(p);
        }
        ingest_agent(db, &item)?;
        if let Some(s) = clean(&item["name"], 160).or_else(|| clean(&item["title"], 160)) {
            labels.insert(id, s);
        }
    }
    Ok(labels)
}
pub fn update_samples(db: &Connection, samples: &mut Samples) -> Result<Limits> {
    let mut q = db.prepare("SELECT rowid,data FROM responses WHERE rowid>? ORDER BY rowid")?;
    let mut rows = q.query([samples.through])?;
    while let Some(row) = rows.next()? {
        let data: String = row.get(1)?;
        if let Ok(r) = serde_json::from_str::<Record>(&data) {
            samples.add(&r);
        }
        samples.through = row.get(0)?;
    }
    Ok(samples.limits())
}
pub fn recent(
    db: &Connection,
    limits: &Limits,
    agents: &Directory,
) -> Result<(Vec<Record>, Vec<Value>)> {
    let mut q=db.prepare("SELECT r.data,c.data FROM responses r LEFT JOIN charges c ON r.id=c.id ORDER BY r.at DESC LIMIT 2000")?;
    let mut rows = q.query([])?;
    let mut live = Vec::new();
    let mut recent = Vec::new();
    let cutoff = now() - 900_000;
    while let Some(row) = rows.next()? {
        let raw: String = row.get(0)?;
        let Ok(mut r) = serde_json::from_str::<Record>(&raw) else {
            continue;
        };
        if r.at < cutoff && recent.len() >= 200 {
            break;
        }
        limits.screen(&mut r);
        if recent.len() < 200 {
            let label = agents.label(&r.thread, &r.project);
            let mut entry = json!(r);
            entry["agent"] = label["agent"].clone();
            entry["sessionTitle"] = label["title"].clone();
            entry["pricing"] = row
                .get::<_, Option<String>>(1)?
                .and_then(|s| serde_json::from_str(&s).ok())
                .unwrap_or(Value::Null);
            recent.push(entry);
        }
        if r.at >= cutoff {
            live.push(r);
        }
    }
    Ok((live, recent))
}
pub fn daily_prices(db: &Connection) -> Result<Vec<Value>> {
    prices_since(db, day_start(now()) - 29 * DAY)
}
pub fn prices_since(db: &Connection, from: i64) -> Result<Vec<Value>> {
    let mut q=db.prepare("SELECT strftime('%Y-%m-%d',at/1000,'unixepoch','+8 hours'),count(*),count(amount),sum(amount),
        sum(CASE WHEN json_extract(data,'$.assumedTier')=1 THEN 1 ELSE 0 END),
        CASE WHEN count(json_extract(data,'$.cachedAmount'))=count(amount)
             THEN sum(json_extract(data,'$.cachedAmount')) END
        FROM charges WHERE at>=? GROUP BY 1 ORDER BY 1")?;
    let rows=q.query_map([from],|r|Ok(json!({"date":r.get::<_,String>(0)?,"records":r.get::<_,u64>(1)?,
        "priced":r.get::<_,u64>(2)?,"amount":r.get::<_,Option<f64>>(3)?,"assumed":r.get::<_,u64>(4)?,
        "cachedAmount":r.get::<_,Option<f64>>(5)?})))?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

/// Group the indexed responses by completion hour. Dashboard requests reuse the
/// collector snapshot, so changing chart modes never scans the ledger.
pub fn hourly_usage(db: &Connection, start: i64) -> Result<Vec<Value>> {
    let mut stmt = db.prepare(
        "SELECT (r.at - ?1) / 3600000 AS slot,
                sum(json_extract(r.data, '$.input')),
                sum(json_extract(r.data, '$.cached')),
                sum(json_extract(r.data, '$.output')),
                count(*), count(c.amount), sum(c.amount)
         FROM responses r LEFT JOIN charges c ON r.id = c.id
         WHERE r.at >= ?1 AND r.at < ?2 AND json_valid(r.data)
         GROUP BY slot ORDER BY slot",
    )?;
    let rows = stmt.query_map([start, start + DAY], |row| {
        Ok(json!({
            "hour":row.get::<_,i64>(0)?,
            "input":row.get::<_,Option<u64>>(1)?,
            "cached":row.get::<_,Option<u64>>(2)?,
            "output":row.get::<_,Option<u64>>(3)?,
            "records":row.get::<_,u64>(4)?,
            "priced":row.get::<_,u64>(5)?,
            "amount":row.get::<_,Option<f64>>(6)?
        }))
    })?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}
