//! Antigravity's desktop, IDE and CLI can mirror the same conversation.
//! Read only the generated transcripts, explicit counters and display metadata.
use crate::{
    db,
    model::{self, DAY, Record, digest, now, text, time, valid_id},
    quota,
};
use anyhow::{Context, Result, ensure};
use rusqlite::Connection;
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    env, fs,
    path::{Path, PathBuf},
    process::Stdio,
};
use tokio::{io::AsyncReadExt, process::Command};

fn folder(p: &Path) -> bool {
    fs::symlink_metadata(p).is_ok_and(|m| m.is_dir())
}
fn regular(p: &Path) -> bool {
    fs::symlink_metadata(p).is_ok_and(|m| m.is_file())
}

fn roots(home: &Path) -> Vec<PathBuf> {
    if home.ends_with("brain") {
        return vec![home.to_owned()];
    }
    if folder(&home.join("brain")) {
        return vec![home.join("brain")];
    }
    ["antigravity", "antigravity-cli", "antigravity-ide"]
        .into_iter()
        .map(|dir| home.join(dir))
        .filter(|p| folder(p))
        .map(|p| p.join("brain"))
        .collect()
}

pub fn conversation(file: &Path) -> Option<&str> {
    file.ancestors()
        .nth(3)?
        .file_name()?
        .to_str()
        .filter(|id| valid_id(id, 160))
}

pub fn transcripts(home: &Path, failed: &mut usize) -> Vec<PathBuf> {
    let mut out = Vec::new();
    for brain in roots(home) {
        if !folder(&brain) {
            continue;
        }
        let Ok(list) = fs::read_dir(brain) else {
            *failed += 1;
            continue;
        };
        for entry in list.flatten() {
            let dir = entry.path();
            let generated = dir.join(".system_generated");
            let logs = generated.join("logs");
            if !folder(&dir) || !folder(&generated) || !folder(&logs) {
                continue;
            }
            // Both files contain the same counters. Prefer the compact one.
            let file = [
                "transcript.jsonl",
                "transcript.jsonl.zst",
                "transcript.jsonl.zstd",
                "transcript_full.jsonl",
                "transcript_full.jsonl.zst",
                "transcript_full.jsonl.zstd",
            ]
            .into_iter()
            .map(|n| logs.join(n))
            .find(|p| regular(p) && fs::metadata(p).is_ok_and(|m| m.len() > 0));
            if let Some(p) = file
                && conversation(&p).is_some()
            {
                out.push(p)
            }
        }
    }
    out
}

// Summaries are optional. Keep titles in memory like the Codex directory;
// never copy prompts, workspace URIs or the summary's raw payload into the index.
pub fn relationships<'a>(
    home: &Path,
    paths: impl Iterator<Item = &'a PathBuf>,
    db: &Connection,
) -> Result<HashMap<String, String>> {
    let paths: Vec<_> = paths.collect();
    let known: HashSet<_> = paths.iter().filter_map(|p| conversation(p)).collect();
    let mut titles = HashMap::new();
    let mut parents = HashMap::new();
    for root in roots(home) {
        let Some(dir) = root.parent() else { continue };
        let path = dir.join("conversation_summaries.db");
        if !regular(&path) {
            continue;
        }
        let Ok(meta) = db::readonly(&path) else {
            continue;
        };
        let Ok(mut stmt) = meta.prepare(
            "SELECT conversation_id,substr(title,1,180),parent_conversation_id
             FROM conversation_summaries LIMIT 100000",
        ) else {
            continue;
        };
        let Ok(rows) = stmt.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, Option<String>>(1)?,
                r.get::<_, Option<String>>(2)?,
            ))
        }) else {
            continue;
        };
        for (id, title, parent) in rows.flatten() {
            if !known.contains(id.as_str()) {
                continue;
            }
            if let Some(title) = title.filter(|t| !t.trim().is_empty()) {
                titles.insert(id.clone(), title.replace(char::is_control, " "));
            }
            if let Some(p) = parent.filter(|v| v != &id && valid_id(v, 160)) {
                parents.insert(id, p);
            }
        }
    }
    for file in &paths {
        let Some(parent) = conversation(file) else {
            continue;
        };
        let Some(dir) = file.ancestors().nth(2) else {
            continue;
        };
        let children = dir.join("subagents");
        if !folder(&children) {
            continue;
        }
        let Ok(list) = fs::read_dir(children) else {
            continue;
        };
        for e in list.flatten() {
            let file = e.path();
            if file.extension().is_none_or(|s| s != "json")
                || !regular(&file)
                || e.metadata().map_or(true, |m| m.len() > 65536)
            {
                continue;
            }
            if let Ok(v) = model::read_json(&file)
                && let Some(child) = v["conversationId"].as_str()
                && Some(child) == file.file_stem().and_then(|s| s.to_str())
                && known.contains(child)
                && child != parent
            {
                parents
                    .entry(child.to_owned())
                    .or_insert_with(|| parent.to_owned());
            }
        }
    }
    let tx = db.unchecked_transaction()?;
    for (child, parent) in parents {
        db::ingest_agent(&tx, &json!({"id":child,"parent_thread_id":parent}))?;
    }
    tx.commit()?;
    Ok(titles)
}

pub fn response(row: &Value, conversation: &str) -> Option<(Record, Option<f64>)> {
    let checkpoint = match (text(&row["source"]), text(&row["type"])) {
        ("MODEL", "PLANNER_RESPONSE") => false,
        ("SYSTEM", "CHECKPOINT") => true,
        _ => return None,
    };
    // An errored step can have consumed tokens. Only count final steps with
    // explicit usage. A model name or a piece of thinking text is not usage.
    if !matches!(
        text(&row["status"]),
        "DONE" | "ERROR" | "CANCELLED" | "CANCELED"
    ) {
        return None;
    }
    let index = row["step_index"].as_u64()?;
    let at = time(&row["created_at"]).filter(|&t| t > 0 && t <= now() + 60_000)?;
    let count = |k: &str| match &row[k] {
        Value::Null => Some(0),
        v => v.as_u64().filter(|&n| n <= 1_000_000_000_000),
    };
    let cached = count("cache_read_tokens")?;
    let written = count("cache_write_tokens")?;
    let input = count("input_tokens")? + cached + written;
    let output = count("output_tokens")?;
    let total = input + output;
    if total == 0 {
        return None;
    }
    let model = text(&row["model"]);
    let model = if valid_id(&model.replace('/', "."), 120) {
        model
    } else if checkpoint {
        "system-checkpoint"
    } else {
        "unknown"
    };
    let ms = |key: &str| row[key].as_i64().filter(|n| (1..=DAY).contains(n));
    let duration = ms("duration_ms");
    let stream = ms("stream_duration_ms").filter(|&s| duration.is_none_or(|d| s <= d));
    let r = Record {
        id: format!(
            "agy-{}",
            &digest(format!("agy:{conversation}:{index}"))[..32]
        ),
        kind: "response".into(),
        thread: conversation.into(),
        turn: index.to_string(),
        model: model.into(),
        at,
        tier: "unknown".into(),
        input,
        cached,
        written: Some(written),
        output,
        total,
        reasoning: count("reasoning_tokens")?.min(output),
        duration,
        stream,
        timing_version: 1,
        timing_basis: if duration.is_some() || stream.is_some() {
            "recorded"
        } else {
            "unknown"
        }
        .into(),
        ..Record::default()
    };
    let cost = row["cost_usd"]
        .as_f64()
        .filter(|v| v.is_finite() && *v >= 0.);
    r.valid().then_some((r, cost))
}

// 'agy usage --json' groups buckets by model. A custom status line instead
// receives a flat quota map. Never treat context_window or credits as limits.
pub fn windows(payload: &Value, at: i64) -> Vec<Value> {
    let mut groups = BTreeMap::<String, [Option<Value>; 2]>::new();
    let mut add = |key: &str, b: &Value| {
        if b["disabled"] == true || !valid_id(key, 106) {
            return;
        }
        let Some(fraction) = b["remaining_fraction"]
            .as_f64()
            .filter(|n| (0.0..=1.0).contains(n))
        else {
            return;
        };
        let lower = key.to_ascii_lowercase();
        let mut name = lower.as_str();
        let mut window = text(&b["window"]);
        for suffix in ["weekly", "5h", "five_hour", "seven_day"] {
            if let Some(prefix) = lower
                .strip_suffix(suffix)
                .filter(|p| p.is_empty() || p.ends_with(['-', '_', ':', '.']))
            {
                name = prefix.trim_end_matches(['-', '_', ':', '.']);
                if window.is_empty() {
                    window = suffix;
                }
                break;
            }
        }
        let (slot, minutes) = match window {
            "5h" | "five_hour" => (0, 300),
            "weekly" | "seven_day" => (1, 10080),
            _ => return,
        };
        let name = if name.is_empty() { "default" } else { name };
        if groups.len() >= 32 && !groups.contains_key(name) {
            return;
        }
        let reset = match &b["reset_time"] {
            Value::String(_) => time(&b["reset_time"]).map(|v| v / 1000),
            n if n.is_i64() => n
                .as_i64()
                .map(|s| if s > 10_000_000_000 { s / 1000 } else { s }),
            _ => b["reset_in_seconds"]
                .as_i64()
                .filter(|n| (0..=604800).contains(n))
                .map(|s| at / 1000 + s),
        };
        let used = ((1. - fraction) * 100_000_000.).round() / 1_000_000.;
        groups.entry(name.to_owned()).or_default()[slot] = Some(json!({
            "usedPercent":used,"minutes":minutes,"resetAt":reset
        }));
    };
    if let Some(map) = payload["quota"].as_object() {
        for (k, b) in map.iter().take(128) {
            add(k, b)
        }
    }
    let data = payload.pointer("/command/data").unwrap_or(payload);
    for group in data["groups"].as_array().into_iter().flatten().take(32) {
        for b in group["buckets"].as_array().into_iter().flatten().take(32) {
            add(text(&b["id"]), b);
        }
    }
    let mut events = Vec::new();
    for (id, [short, week]) in groups {
        let label = match id.as_str() {
            "gemini" => "Gemini",
            "3p" => "Claude / GPT",
            "default" => "Antigravity",
            _ => &id,
        };
        let raw = json!({"limitId":format!("agy.{id}"),"limitName":label,"primary":short,"secondary":week});
        if let Some(mut q) = quota::event(&raw, at, false) {
            q["account"] = json!(true);
            events.push(q);
        }
    }
    events.sort_by_key(|q| q["limitId"] != "agy.gemini");
    events
}

pub fn store(dir: &Path, windows: &[Value]) -> Result<()> {
    ensure!(!windows.is_empty(), "invalid_response");
    model::save_json(
        &dir.join("quota.json"),
        &json!({"version":1,"windows":windows}),
    )
}

fn executable() -> Option<PathBuf> {
    if let Some(p) = crate::configured_path("CODEX_DESK_AGY_BIN") {
        return (p.is_absolute() && p.is_file()).then_some(p);
    }
    let name = if cfg!(windows) { "agy.exe" } else { "agy" };
    let mut dirs = Vec::new();
    if let Some(p) = crate::configured_path("LOCALAPPDATA") {
        dirs.push(p.join("agy/bin"));
        dirs.push(p.join("Programs/Antigravity/resources/bin"));
    }
    if let Some(p) = env::home_dir() {
        dirs.push(p.join(".local/bin"));
        dirs.push(p.join(".gemini/bin"));
    }
    dirs.extend(env::split_paths(&env::var_os("PATH").unwrap_or_default()));
    // A private, user-supplied portable copy can coexist with the regular CLI.
    if let Some(p) = crate::configured_path("LOCALAPPDATA") {
        dirs.push(p.join("CodexUsageDesk/tools/agy"));
    }
    dirs.into_iter()
        .filter(|p| p.is_absolute())
        .map(|p| p.join(name))
        .find(|p| p.is_file())
}

pub async fn query(dir: &Path) -> Result<(i64, Vec<Value>)> {
    let mut command = Command::new(executable().context("client_missing")?);
    command
        .args(["usage", "--json"])
        .current_dir(dir)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    #[cfg(windows)]
    command.creation_flags(0x08000000);
    let mut child = command.spawn().context("client_unavailable")?;
    let mut bytes = Vec::new();
    child
        .stdout
        .take()
        .context("client_unavailable")?
        .take(1_048_577)
        .read_to_end(&mut bytes)
        .await?;
    ensure!(bytes.len() <= 1_048_576, "invalid_response");
    ensure!(child.wait().await?.success(), "query_failed");
    let v: Value = serde_json::from_slice(&bytes).context("invalid_response")?;
    ensure!(
        v["status"].is_null() || v["status"] == "SUCCESS",
        "query_failed"
    );
    let at = now();
    let items = windows(&v, at);
    store(dir, &items)?;
    Ok((at, items))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn counters_are_additive_and_only_explicit_clocks_and_costs_are_used() {
        let mut row = json!({"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","step_index":1,
            "created_at":"2026-01-01T00:00:00Z","model":"gemini-4-test","input_tokens":3,
            "cache_read_tokens":19,"output_tokens":8,"content":"PRIVATE","thinking":"PRIVATE"});
        let (r, cost) = response(&row, "one").unwrap();
        assert_eq!((r.input, r.cached, r.output, r.total), (22, 19, 8, 30));
        assert_eq!((r.duration, r.stream, cost), (None, None, None));
        assert!(!serde_json::to_string(&r).unwrap().contains("PRIVATE"));
        assert_ne!(r.id, response(&row, "two").unwrap().0.id);
        row["status"] = json!("ERROR");
        row["duration_ms"] = json!(6000);
        row["stream_duration_ms"] = json!(3000);
        row["cost_usd"] = json!(0.02);
        let (updated, cost) = response(&row, "one").unwrap();
        assert_eq!(updated.id, r.id);
        assert_eq!(
            (updated.duration, updated.stream, cost),
            (Some(6000), Some(3000), Some(0.02))
        );
        row["type"] = json!("CHECKPOINT");
        assert!(response(&row, "one").is_none());
        row["source"] = json!("SYSTEM");
        row["model"] = Value::Null;
        assert_eq!(response(&row, "one").unwrap().0.model, "system-checkpoint");
        row["input_tokens"] = json!(-1);
        assert!(response(&row, "one").is_none());
    }

    #[test]
    fn separates_quota_groups_and_never_infers_a_missing_reset_or_uses_context() {
        let t = 1_800_000_000_000;
        let payload = json!({"conversation_id":"PRIVATE","status":"SUCCESS","command":{"data":{"groups":[
            {"name":"PRIVATE","buckets":[{"id":"3p-weekly","window":"weekly","remaining_fraction":0.0}]},
            {"buckets":[{"id":"gemini-weekly","window":"weekly","remaining_fraction":1.0,"reset_time":"2027-01-17T00:00:00Z"},
                {"id":"gemini-5h","window":"5h","remaining_fraction":0.372,"reset_in_seconds":5400},
                {"id":"other-5h","remaining_fraction":1.1},{"id":"disabled-weekly","disabled":true,"remaining_fraction":1.0}]}
        ]}}});
        let q = windows(&payload, t);
        assert_eq!(q.len(), 2);
        assert_eq!(q[0]["limitId"], "agy.gemini");
        assert_eq!(q[0]["primary"]["usedPercent"], 62.8);
        assert_eq!(q[0]["primary"]["resetAt"], (t / 1000 + 5400) as f64);
        assert_eq!(q[0]["secondary"]["usedPercent"], 0.);
        assert!(q[0]["secondary"]["resetAt"].as_f64().is_some());
        assert_eq!(q[1]["limitId"], "agy.3p");
        assert!(q[1]["primary"].is_null());
        assert_eq!(q[1]["secondary"]["usedPercent"], 100.);
        assert!(q[1]["secondary"]["resetAt"].is_null());
        assert!(!json!(q).to_string().contains("PRIVATE"));
        assert!(windows(&json!({"context_window":{"remaining_percentage":10},"quota":{"credits":{"remaining_amount":42}}}),t).is_empty());
    }
}
