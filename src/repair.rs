//! Explicit offline maintenance for pre-v2 generation timings.
//! Reuse the same parser and frame validation as the live collector.
use crate::{
    collector, db,
    model::{Config, Record, now, text},
};
use anyhow::{Result, ensure};
use rusqlite::{Connection, params};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    fs,
    io::Write,
    path::PathBuf,
};

const FIELDS: [&str; 4] = ["stream", "firstDelay", "streamReason", "timingVersion"];

fn patch(old: &Value, r: &Record) -> Option<Value> {
    let fresh = json!(r);
    if [
        "thread",
        "at",
        "input",
        "cached",
        "written",
        "output",
        "reasoning",
        "total",
    ]
    .iter()
    .any(|k| old[k] != fresh[k])
    {
        return None;
    }
    let mut next = old.clone();
    for key in FIELDS {
        next[key] = fresh[key].clone();
    }
    let duration = old["duration"].as_i64().filter(|&n| n > 0);
    if let (Some(ms), Some(len)) = (duration, r.stream)
        && len > ms
    {
        next["stream"] = Value::Null;
        next["streamReason"] = json!("invalid_item_timing");
    }
    next["firstDelay"] = json!(
        duration
            .zip(next["stream"].as_i64())
            .map(|(ms, len)| ms - len)
    );
    Some(next)
}

pub fn run(cfg: &Config, apply: bool) -> Result<Value> {
    ensure!(cfg.db().is_file(), "missing timing database");
    let mut db = if apply {
        Connection::open(cfg.db())?
    } else {
        db::readonly(&cfg.db())?
    };
    let mut candidates = HashMap::new();
    let mut threads = HashSet::new();
    {
        let mut stmt=db.prepare("SELECT id,data FROM responses WHERE json_extract(data,'$.stream')>0 AND COALESCE(json_extract(data,'$.timingVersion'),0)<2")?;
        for row in stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))? {
            let (id, raw) = row?;
            let v: Value = serde_json::from_str(&raw)?;
            threads.insert(text(&v["thread"]).to_owned());
            candidates.insert(id, (raw, v));
        }
    }
    let files=db.prepare("SELECT path,json_extract(state,'$.parser.thread') FROM files ORDER BY path LIKE '%.zst',path")?
        .query_map([],|r|Ok((PathBuf::from(r.get::<_,String>(0)?),r.get::<_,Option<String>>(1)?.unwrap_or_default())))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let mut replacements = vec![];
    let (mut scanned, mut failed, mut mismatched, mut corrected) = (0, 0, 0, 0);
    for (path, thread) in files {
        if candidates.is_empty() {
            break;
        }
        if !threads.contains(&thread) || !path.is_file() {
            continue;
        }
        scanned += 1;
        let Ok(records) = collector::replay(&path) else {
            failed += 1;
            continue;
        };
        for r in records {
            let Some((_, prior)) = candidates.get(&r.id) else {
                continue;
            };
            let Some(next) = patch(prior, &r) else {
                mismatched += 1;
                continue;
            };
            if prior["stream"] != next["stream"] {
                corrected += 1;
            }
            let (raw, old) = candidates.remove(&r.id).unwrap();
            replacements.push((r.id, raw, old, next));
        }
    }
    let mut backup = None;
    if apply && !replacements.is_empty() {
        let path = cfg.state.join(format!("timing-before-{}.jsonl", now()));
        let mut file = fs::File::create_new(&path)?;
        for (id, _, old, _) in &replacements {
            let mut values = json!({});
            for key in FIELDS {
                if let Some(v) = old.get(key) {
                    values[key] = v.clone();
                }
            }
            writeln!(file, "{}", json!({"id":id,"timing":values}))?;
        }
        file.sync_all()?;
        backup = Some(path);
        let tx = db.transaction()?;
        for (id, raw, _, next) in &replacements {
            ensure!(
                tx.execute(
                    "UPDATE responses SET data=? WHERE id=? AND data=?",
                    params![next.to_string(), id, raw]
                )? == 1,
                "ledger changed during repair"
            );
        }
        tx.commit()?;
    }
    Ok(
        json!({"apply":apply,"backup":backup,"files":scanned,"failedFiles":failed,"reviewed":replacements.len(),"corrected":corrected,"mismatched":mismatched,"remaining":candidates.len()}),
    )
}
