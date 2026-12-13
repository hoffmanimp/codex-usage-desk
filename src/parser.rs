use crate::model::{Record, text, time};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Parser {
    pub thread: String,
    project: String,
    model: String,
    tier: String,
    created: Option<i64>,
    child: bool,
    pending: Option<i64>,
    pending_basis: Option<String>,
    active: Option<Active>,
    finalized_items: Vec<String>,
    turn: String,
    legacy: u64,
}
#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
struct Active {
    start: Option<i64>,
    basis: Option<String>,
    end: i64,
    first_id: String,
    first_start: Option<i64>,
    first_has_timing: bool,
    first_timing_reason: Option<String>,
    tier: String,
    ids: Vec<String>,
}
fn tier(p: &Value) -> Option<String> {
    p.get("service_tier")
        .or_else(|| p.get("serviceTier"))
        .map(|v| match text(v).trim() {
            "" => "unknown".into(),
            s => s.into(),
        })
}
fn number(v: &Value) -> u64 {
    v.as_u64().filter(|n| *n < 1 << 53).unwrap_or_default()
}
impl Parser {
    pub fn restore(v: &Value) -> Option<Self> {
        let mut parser: Self = serde_json::from_value(v.clone()).ok()?;
        // Checkpoints before v2 could mark unverified first items as measured.
        if let Some(active) = parser.active.as_mut()
            && v["active"].get("firstTimingReason").is_none()
        {
            active.first_has_timing = false;
            active.first_timing_reason = Some("unverified_item_timing".into());
        }
        Some(parser)
    }
    fn boundary(&mut self, at: i64, basis: &str) {
        self.pending = Some(at);
        self.pending_basis = Some(basis.into());
    }
    fn output(&mut self, end: i64, id: &str, start: Option<i64>, reason: Option<&str>) {
        if !id.is_empty() && self.finalized_items.iter().any(|x| x == id) {
            return;
        }
        let a = self.active.get_or_insert_with(|| Active {
            start: self.pending,
            basis: self.pending_basis.clone(),
            end,
            first_id: id.into(),
            first_start: start,
            first_has_timing: start.is_some() && reason.is_none(),
            first_timing_reason: reason.map(str::to_owned),
            tier: if self.tier.is_empty() {
                "unknown".into()
            } else {
                self.tier.clone()
            },
            ids: vec![],
        });
        a.end = a.end.max(end);
        if !id.is_empty() {
            if !a.ids.iter().any(|x| x == id) {
                a.ids.push(id.into());
            }
            if id == a.first_id && start.is_some() {
                a.first_start = start;
                a.first_has_timing = reason.is_none();
                a.first_timing_reason = reason.map(str::to_owned);
            }
        }
    }
    pub fn accepts(&self, p: &Value, at: i64) -> bool {
        let tid = text(&p["thread_id"]);
        (tid.is_empty() || tid == self.thread) && (!self.child || at >= self.created.unwrap_or(0))
    }
    pub fn feed(&mut self, row: &Value) -> Option<Record> {
        let at = time(&row["timestamp"])?;
        let p = &row["payload"];
        let typ = text(&p["type"]);
        if row["type"] == "session_meta" {
            if self.thread.is_empty() {
                self.thread = text(
                    p.get("id")
                        .filter(|v| !text(v).is_empty())
                        .unwrap_or(&p["thread_id"]),
                )
                .to_owned();
                self.project = text(&p["cwd"])
                    .trim_end_matches(['\\', '/'])
                    .rsplit(['\\', '/'])
                    .next()
                    .unwrap_or_default()
                    .into();
                self.created = Some(at);
                self.child = !text(&p["forked_from_id"]).is_empty()
                    || !text(&p["parent_thread_id"]).is_empty()
                    || !p["source"]["subagent"].is_null();
            }
            return None;
        }
        if !self.accepts(p, at) {
            return None;
        }
        match text(&row["type"]) {
            "turn_context" => {
                if !text(&p["model"]).is_empty() {
                    self.model = text(&p["model"]).into();
                }
                if let Some(t) = tier(p) {
                    self.tier = t;
                }
            }
            "event_msg" => match typ {
                "thread_settings_applied" => {
                    if let Some(t) = tier(&p["thread_settings"]) {
                        self.tier = t;
                    }
                }
                "task_started" => {
                    self.turn = text(&p["turn_id"]).into();
                    self.active = None;
                    self.boundary(at, "turn_start");
                }
                "item_completed" => {
                    let item = &p["item"];
                    let end = time(&p["completed_at_ms"]).unwrap_or(at);
                    match text(&item["type"]) {
                        "UserMessage" => self.boundary(end, "user_message"),
                        "Reasoning" | "AgentMessage" => {
                            let start = time(&p["started_at_ms"]);
                            let empty = |v: &Value| v.as_array().is_some_and(Vec::is_empty);
                            let hidden = item["type"] == "Reasoning"
                                && empty(&item["summary_text"])
                                && empty(&item["raw_content"]);
                            let reason = if hidden {
                                Some("hidden_reasoning_timing")
                            } else if start.is_none_or(|s| s >= end) {
                                Some("unmeasured_item_timing")
                            } else {
                                None
                            };
                            self.output(end, text(&item["id"]), start, reason);
                        }
                        _ => {}
                    }
                }
                "token_count" => self.legacy += 1,
                _ => {}
            },
            "response_item" => match (typ, text(&p["role"])) {
                ("function_call_output" | "custom_tool_call_output", _) => {
                    self.boundary(at, "tool_completed")
                }
                ("message", "user") => self.boundary(at, "user_message"),
                ("reasoning" | "function_call" | "custom_tool_call", _)
                | ("message", "assistant") => {
                    self.output(at, text(&p["id"]), None, Some("missing_item_timing"))
                }
                _ => {}
            },
            "token_usage_record"
                if !self.thread.is_empty()
                    && !text(&p["response_id"]).is_empty()
                    && p["usage"].is_object() =>
            {
                let u = &p["usage"];
                let input = number(&u["input_tokens"]);
                let output = number(&u["output_tokens"]);
                let cached = number(&u["cached_input_tokens"]).min(input);
                let written = (!u["cache_write_input_tokens"].is_null())
                    .then(|| number(&u["cache_write_input_tokens"]).min(input - cached));
                let active = self.active.take();
                let a = active.as_ref();
                let start = a.and_then(|v| v.start);
                let end = a.map_or(at, |v| v.end);
                let duration = start.and_then(|s| end.checked_sub(s)).filter(|d| *d > 0);
                let first = a
                    .filter(|v| v.first_has_timing)
                    .and_then(|v| v.first_start)
                    .filter(|f| *f < end && start.is_none_or(|s| *f >= s));
                let stream = first.and_then(|t| end.checked_sub(t));
                let basis = if duration.is_some() {
                    a.and_then(|v| v.basis.clone()).unwrap_or_default()
                } else {
                    "unavailable".into()
                };
                let service = tier(p)
                    .or_else(|| a.map(|v| v.tier.clone()).filter(|t| !t.is_empty()))
                    .unwrap_or_else(|| self.tier.clone());
                let record = Record {
                    kind: "response".into(),
                    id: text(&p["response_id"]).into(),
                    thread: self.thread.clone(),
                    turn: p["turn_id"]
                        .as_str()
                        .filter(|s| !s.is_empty())
                        .unwrap_or(&self.turn)
                        .into(),
                    project: self.project.clone(),
                    model: if self.model.is_empty() {
                        "unknown".into()
                    } else {
                        self.model.clone()
                    },
                    tier: if service.is_empty() {
                        "unknown".into()
                    } else {
                        service
                    },
                    at: end,
                    requested_at: Some(start.unwrap_or(at)),
                    input,
                    cached,
                    written,
                    output,
                    reasoning: number(&u["reasoning_output_tokens"]).min(output),
                    total: input + output,
                    cache_write_ttl: u["cache_write_ttl"]
                        .as_str()
                        .filter(|s| matches!(*s, "30m" | "12h"))
                        .map(str::to_owned),
                    duration,
                    stream,
                    timing_version: 2,
                    first_delay: first.zip(start).map(|(f, s)| f - s),
                    stream_reason: if stream.is_some() {
                        None
                    } else {
                        Some(
                            a.and_then(|v| v.first_timing_reason.clone())
                                .unwrap_or_else(|| "invalid_item_timing".into()),
                        )
                    },
                    timing_basis: basis,
                };
                if let Some(a) = active {
                    self.finalized_items.extend(a.ids);
                    self.finalized_items
                        .drain(..self.finalized_items.len().saturating_sub(96));
                }
                if self.pending.is_none_or(|p| p < end) {
                    self.boundary(end, "previous_response");
                }
                return Some(record);
            }
            _ => {}
        }
        None
    }
}

fn strings(v: &Value, keys: &[&str]) -> Value {
    let mut result = json!({});
    for key in keys {
        if let Some(s) = v[key].as_str() {
            result[key] = json!(s.chars().take(1024).collect::<String>());
        }
    }
    result
}
fn model(p: &Value) -> Value {
    let mut v = strings(p, &["model", "model_name"]);
    if p["metadata"].is_object() {
        v["metadata"] = strings(&p["metadata"], &["model"]);
    }
    v
}
fn usage(v: &Value) -> Value {
    if !v.is_object() {
        return Value::Null;
    }
    let mut clean = json!({});
    for k in [
        "input_tokens",
        "prompt_tokens",
        "input",
        "cached_input_tokens",
        "cache_read_input_tokens",
        "cached_tokens",
        "cache_creation_input_tokens",
        "cache_write_input_tokens",
        "output_tokens",
        "completion_tokens",
        "output",
        "reasoning_output_tokens",
        "reasoning_tokens",
        "total_tokens",
    ] {
        if v[k].as_u64().is_some() {
            clean[k] = v[k].clone();
        }
    }
    clean
}
// Build the numeric compatibility feed from an allowlist. Never copy message
// content, instructions, tool arguments, or authentication data to the mirror.
pub fn history_row(row: &Value) -> Option<Value> {
    let p = &row["payload"];
    let typ = text(&p["type"]);
    let mut data = match text(&row["type"]) {
        "session_meta" => {
            let mut v = strings(
                p,
                &[
                    "id",
                    "thread_id",
                    "timestamp",
                    "originator",
                    "forked_from_id",
                    "parent_thread_id",
                ],
            );
            if let Some(s) = p["source"].as_str() {
                v["source"] = json!(s.chars().take(1024).collect::<String>());
            } else if let Some(s) = p["source"].get("subagent") {
                v["source"] = json!({"subagent":{"thread_spawn":strings(&s["thread_spawn"],&["parent_thread_id"])}});
            }
            v
        }
        "turn_context" => model(p),
        "token_usage_record" if p["response_id"].is_string() && p["usage"].is_object() => {
            let mut v = model(p);
            for k in ["usage", "thread_token_usage"] {
                v[k] = usage(&p[k]);
            }
            v
        }
        "event_msg" if typ == "token_count" && p["info"].is_object() => {
            let mut v = model(p);
            v["type"] = json!(typ);
            let mut info = model(&p["info"]);
            for k in ["total_token_usage", "last_token_usage"] {
                info[k] = usage(&p["info"][k]);
            }
            v["info"] = info;
            v
        }
        "event_msg" if typ == "thread_settings_applied" => {
            json!({"type":typ,"thread_settings":strings(&p["thread_settings"],&["service_tier"])})
        }
        "event_msg" if matches!(typ, "task_started" | "task_complete" | "turn_aborted") => {
            json!({"type":typ})
        }
        "compacted" => strings(p, &["compaction_response_id"]),
        _ => return None,
    };
    if matches!(
        text(&row["type"]),
        "turn_context" | "token_usage_record" | "event_msg"
    ) {
        for k in ["thread_id", "turn_id", "response_id"] {
            if let Some(s) = p[k].as_str() {
                data[k] = json!(s.chars().take(1024).collect::<String>());
            }
        }
    }
    let timestamp = row["timestamp"].as_str()?;
    Some(json!({"timestamp":timestamp,"type":row["type"],"payload":data}))
}
