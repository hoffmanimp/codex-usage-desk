use crate::{
    db::{self, Directory},
    model::{Config, DAY, Limits, Record, day, day_start, now, ratio, text, valid_id},
    pricing::{Versions, explain},
};
use anyhow::{Context, Result, ensure};
use rusqlite::params;
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, HashMap},
    time::{Duration, Instant},
};
use uuid::Uuid;

pub type Params = HashMap<String, String>;
fn param<'a>(p: &'a Params, k: &str, default: &'a str) -> &'a str {
    p.get(k)
        .map(String::as_str)
        .filter(|s| !s.is_empty())
        .unwrap_or(default)
}
pub fn period(p: &Params) -> Result<i64> {
    let days = param(p, "days", "1")
        .parse()
        .map_err(|_| anyhow::anyhow!("invalid_query"))?;
    ensure!(
        matches!(days, 1 | 7 | 30)
            || (days == 90 && matches!(param(p, "mode", "codex"), "pi" | "dsh" | "claude" | "agy")),
        "invalid_query"
    );
    Ok(days)
}
#[derive(Default)]
struct Totals {
    count: u64,
    input: u64,
    cached: u64,
    written: u64,
    writes: u64,
    output: u64,
    reasoning: u64,
    priced: u64,
    assumed: u64,
    amount: f64,
    first: i64,
    last: i64,
    stream_count: u64,
    stream_output: u64,
    stream_ms: u64,
    timed_count: u64,
    timed_output: u64,
    timed_ms: u64,
}
impl Totals {
    fn add(&mut self, r: &Record, amount: Option<f64>, assumed: bool) {
        if self.count == 0 || r.at < self.first {
            self.first = r.at;
        }
        self.last = self.last.max(r.at);
        self.count += 1;
        self.input += r.input;
        self.cached += r.cached;
        self.output += r.output;
        self.reasoning += r.reasoning;
        if let Some(n) = r.written {
            self.writes += 1;
            self.written += n;
        }
        if let Some(v) = amount {
            self.priced += 1;
            self.amount += v;
            self.assumed += u64::from(assumed);
        }
        if r.output > 0 {
            if let Some(ms) = r.stream.filter(|&n| n > 0) {
                self.stream_count += 1;
                self.stream_output += r.output;
                self.stream_ms += ms as u64;
            }
            if let Some(ms) = r.duration.filter(|&n| n > 0) {
                self.timed_count += 1;
                self.timed_output += r.output;
                self.timed_ms += ms as u64;
            }
        }
    }
    fn fields(&self) -> Value {
        json!({"count":self.count,"input":self.input,"cached":self.cached,"written":self.written,"writeKnown":self.writes,"output":self.output,
            "reasoning":self.reasoning,"priced":self.priced,"assumed":self.assumed,"amount":(self.priced>0).then_some(self.amount),
            "firstAt":self.first,"lastAt":self.last,"streamCount":self.stream_count,"timedCount":self.timed_count,
            "tokens":self.input+self.output,"unpriced":self.count-self.priced,"cacheRate":ratio(self.cached,self.input),
            "generationTps":ratio(self.stream_output,self.stream_ms).map(|x|x*1000.0),
            "effectiveTps":ratio(self.timed_output,self.timed_ms).map(|x|x*1000.0)})
    }
}
fn merge(mut value: Value, extra: Value) -> Value {
    value
        .as_object_mut()
        .unwrap()
        .extend(extra.as_object().unwrap().clone());
    value
}
#[derive(Default)]
struct Session {
    totals: Totals,
    project: String,
    members: Vec<String>,
    incomplete: bool,
}
impl Session {
    fn value(&self, id: &str, dir: &Directory) -> Value {
        let mut v = merge(dir.label(id, &self.project), self.totals.fields());
        v["project"] = json!(self.project);
        if !self.members.is_empty() {
            v["memberIds"] = json!(self.members);
            v["agentCount"] = json!(self.members.len());
            v["ownershipIncomplete"] = json!(self.incomplete);
        }
        v
    }
}
#[derive(Default)]
struct Fees {
    amount: f64,
    priced: u64,
    unpriced: u64,
    assumed: u64,
    decomposed: u64,
    unexplained: f64,
    amounts: [f64; 4],
    tokens: [u64; 4],
    unknown: [bool; 4],
    reasons: BTreeMap<String, u64>,
    missing: BTreeMap<String, u64>,
    versions: BTreeMap<String, u64>,
}
impl Fees {
    fn add(&mut self, c: &Value, b: &Value) {
        let Some(amount) = c["amount"].as_f64() else {
            self.unpriced += 1;
            *self
                .reasons
                .entry(
                    c["reason"]
                        .as_str()
                        .unwrap_or("pricing_pending")
                        .to_string(),
                )
                .or_default() += 1;
            return;
        };
        self.priced += 1;
        self.amount += amount;
        self.assumed += u64::from(c["assumedTier"] == true);
        if let Some(id) = c["versionId"].as_str() {
            *self.versions.entry(id.into()).or_default() += 1;
        }
        if b["available"] != true {
            self.unexplained += amount;
            *self.missing.entry(text(&b["reason"]).into()).or_default() += 1;
            return;
        }
        self.decomposed += 1;
        for i in 0..4 {
            let p = &b["parts"][i];
            self.amounts[i] += p["amount"].as_f64().unwrap_or_default();
            if let Some(t) = p["tokens"].as_u64() {
                self.tokens[i] += t;
            } else {
                self.unknown[i] = true;
            }
        }
    }
    fn value(&self) -> Value {
        let reasons = |items: &BTreeMap<String, u64>| {
            let mut rows = items
                .iter()
                .map(|(k, n)| json!({"reason":k,"count":n}))
                .collect::<Vec<_>>();
            rows.sort_by_key(|v| std::cmp::Reverse(v["count"].as_u64()));
            rows
        };
        let parts=["fresh","cached","written","output"].iter().enumerate().map(|(i,k)|json!({"key":k,
            "amount":(self.decomposed>0).then_some(self.amounts[i]),"tokens":(self.decomposed>0&&!self.unknown[i]).then_some(self.tokens[i])})).collect::<Vec<_>>();
        json!({"amount":(self.priced>0).then_some(self.amount),"priced":self.priced,"unpriced":self.unpriced,"assumed":self.assumed,
            "decomposed":self.decomposed,"unexplained":self.unexplained,"parts":parts,"reasons":reasons(&self.reasons),"missingBreakdowns":reasons(&self.missing),
            "versions":self.versions.iter().map(|(id,n)|json!({"id":id,"count":n})).collect::<Vec<_>>()})
    }
}
fn searchable(v: &Value) -> String {
    let a = &v["agent"];
    [
        &v["title"],
        &v["project"],
        &v["id"],
        &a["path"],
        &a["nickname"],
        &a["role"],
        &a["parentId"],
        &a["parentTitle"],
    ]
    .iter()
    .filter_map(|v| v.as_str())
    .collect::<Vec<_>>()
    .join(" ")
    .to_lowercase()
}
struct Entry {
    value: Value,
    search: String,
}
struct Snapshot {
    id: String,
    key: String,
    created: i64,
    access: i64,
    common: Value,
    list: Vec<Entry>,
    detail: Option<Value>,
    rows: Vec<Vec<u8>>,
}
struct Selection<'a> {
    scope: &'a str,
    days: i64,
    thread: Option<&'a str>,
}
impl Selection<'_> {
    fn key(&self) -> String {
        format!(
            "{}/{}/{}",
            self.days,
            self.scope,
            self.thread.unwrap_or_default()
        )
    }
    fn build(
        &self,
        cfg: &Config,
        dir: &Directory,
        limits: &Limits,
        versions: &Versions,
    ) -> Result<Snapshot> {
        let start = Instant::now();
        let at = now();
        let from = day_start(at) - (self.days - 1) * DAY;
        let combined = self.scope == "conversation";
        let selected = self.thread.map(|id| {
            if combined {
                dir.root(id).0
            } else {
                id.to_owned()
            }
        });
        let db = db::readonly(&cfg.db())?;
        let mut stmt = db.prepare(
            "SELECT r.data,c.amount,c.data FROM responses r LEFT JOIN charges c ON r.id=c.id
           WHERE r.at>=? AND r.at<=? ORDER BY r.at,r.rowid",
        )?;
        let mut cursor = stmt.query(params![from, at])?;
        let mut own = HashMap::<String, Session>::new();
        let mut groups = HashMap::<String, Session>::new();
        let mut roots = HashMap::new();
        let mut invalid = 0;
        let mut models = BTreeMap::<String, Totals>::new();
        let mut fees = Fees::default();
        let mut rows = Vec::new();
        while let Some(row) = cursor.next()? {
            ensure!(start.elapsed() < Duration::from_secs(8), "query_budget");
            let raw = row.get_ref(0)?.as_str()?;
            let Ok(mut r) = serde_json::from_str::<Record>(raw) else {
                invalid += 1;
                continue;
            };
            if !r.valid() {
                invalid += 1;
                continue;
            }
            let mut amount = row
                .get::<_, Option<f64>>(1)?
                .filter(|v| v.is_finite() && *v >= 0.);
            let mut charge = match row.get_ref(2)?.as_str_or_null()? {
                Some(s) => match serde_json::from_str::<Value>(s) {
                    Ok(v) => v,
                    Err(_) => {
                        invalid += 1;
                        continue;
                    }
                },
                None => Value::Null,
            };
            if charge.is_object() {
                charge["amount"] = json!(amount);
                // A query can race the initial ledger upgrade.
                if charge["source"] != "agent" && charge["basis"] != "base" {
                    crate::pricing::normalize_base(&mut charge, versions);
                    amount = charge["amount"].as_f64();
                }
            }
            limits.screen(&mut r);
            let assumed = charge["assumedTier"] == true;
            let a = own.entry(r.thread.clone()).or_default();
            let first = a.totals.count == 0;
            a.project.clone_from(&r.project);
            a.totals.add(&r, amount, assumed);
            let subject = if combined {
                let (id, incomplete) = roots
                    .entry(r.thread.clone())
                    .or_insert_with(|| dir.root(&r.thread));
                let g = groups.entry(id.clone()).or_default();
                if first {
                    g.members.push(r.thread.clone());
                }
                if g.project.is_empty() || r.thread == *id {
                    g.project.clone_from(&r.project);
                }
                g.incomplete |= *incomplete;
                g.totals.add(&r, amount, assumed);
                id.as_str()
            } else {
                r.thread.as_str()
            };
            if selected.as_deref() == Some(subject) {
                ensure!(rows.len() < 20_000, "detail_too_large");
                models
                    .entry(r.model.clone())
                    .or_default()
                    .add(&r, amount, assumed);
                let breakdown = explain(&charge, versions);
                fees.add(&charge, &breakdown);
                let price=charge.as_object().map(|_|json!({"amount":amount,"reason":charge["reason"],"versionId":charge["versionId"],"tier":charge["tier"],"long":charge["long"],"assumedTier":charge["assumedTier"]}));
                let label = dir.label(&r.thread, &r.project);
                rows.push(serde_json::to_vec(&json!({"id":r.id,"thread":r.thread,"sessionTitle":label["title"],"at":r.at,"model":r.model,"tier":r.tier,
                    "input":r.input,"cached":r.cached,"written":r.written,"output":r.output,"reasoning":r.reasoning,"duration":r.duration,"stream":r.stream,
                    "streamReason":r.stream_reason,"timingBasis":r.timing_basis,"pricing":price,"breakdown":breakdown}))?);
            }
        }
        ensure!(start.elapsed() < Duration::from_secs(8), "query_budget");
        let view = Uuid::new_v4().to_string();
        let common = json!({"view":view,"days":self.days,"scope":self.scope,"from":day(from),"through":day(at),"capturedAt":at,"invalid":invalid});
        let stats = if combined { &groups } else { &own };
        let mut list = Vec::new();
        let detail = if let Some(id) = selected {
            let s = stats.get(&id).context("not_found")?;
            let related = |member: &str| {
                let mut v = own
                    .get(member)
                    .map(|x| x.value(member, dir))
                    .unwrap_or_else(|| dir.label(member, ""));
                v["available"] = json!(own.contains_key(member));
                v
            };
            let original = self.thread.unwrap_or_default();
            let relations = json!({"parent":dir.parent(original).map(related),
                "children":dir.children.get(original).into_iter().flatten().map(|k|related(k)).collect::<Vec<_>>(),
                "conversation":related(&dir.root(original).0),
                "members":s.members.iter().map(|m|related(m)).collect::<Vec<_>>()});
            let mut by_model: Vec<_> = models
                .iter()
                .map(|(name, m)| merge(json!({"name":name}), m.fields()))
                .collect();
            by_model.sort_by_key(|v| std::cmp::Reverse(v["tokens"].as_u64()));
            rows.reverse();
            Some(
                json!({"session":s.value(&id,dir),"relations":relations,"models":by_model,"fees":fees.value()}),
            )
        } else {
            for (id, s) in stats {
                let v = s.value(id, dir);
                let mut search = searchable(&v);
                for member in &s.members {
                    search.push(' ');
                    search.push_str(&searchable(&dir.label(member, &own[member].project)));
                }
                list.push(Entry { value: v, search });
            }
            None
        };
        let mut snapshot = Snapshot {
            id: view,
            key: self.key(),
            created: at,
            access: at,
            common,
            list,
            detail,
            rows,
        };
        if self.thread.is_none() {
            snapshot.common["agents"] = json!(own.len());
        }
        Ok(snapshot)
    }
}

#[derive(Default)]
pub struct Sessions {
    cache: Vec<Snapshot>,
}
impl Sessions {
    pub fn query(
        &mut self,
        cfg: &Config,
        p: &Params,
        detail: bool,
        dir: &Directory,
        limits: &Limits,
        versions: &Versions,
    ) -> Result<Value> {
        let days = period(p)?;
        let scope = param(p, "scope", "conversation");
        let sort = param(p, "sort", "tokens");
        let agent = param(p, "agent", "all");
        let q = param(p, "q", "");
        let view = param(p, "view", "");
        let page: usize = param(p, "page", "0")
            .parse()
            .map_err(|_| anyhow::anyhow!("invalid_query"))?;
        ensure!(
            page <= 10000
                && matches!(scope, "conversation" | "agent")
                && matches!(sort, "tokens" | "output" | "recent" | "cost")
                && matches!(agent, "all" | "main" | "parent" | "subagent" | "unknown")
                && q.chars().count() <= 160,
            "invalid_query"
        );
        let id = param(p, "id", "");
        ensure!(!detail || valid_id(id, 160), "invalid_query");
        ensure!(
            view.is_empty() || Uuid::try_parse(view).is_ok(),
            "invalid_query"
        );
        let selection = Selection {
            days,
            scope,
            thread: detail.then_some(id),
        };
        let key = selection.key();
        let at = now();
        self.cache.retain(|s| at - s.access < 600000);
        let ttl = if param(p, "fresh", "") == "1" {
            1000
        } else {
            15000
        };
        let existing = self.cache.iter().rposition(|s| {
            s.key == key
                && if !view.is_empty() {
                    s.id == view
                } else {
                    at - s.created < ttl && day_start(s.created) == day_start(at)
                }
        });
        let index = if let Some(i) = existing {
            i
        } else {
            ensure!(view.is_empty(), "expired");
            let snap = selection.build(cfg, dir, limits, versions)?;
            if detail
                && self.cache.iter().filter(|s| s.detail.is_some()).count() >= 2
                && let Some(i) = self.cache.iter().position(|s| s.detail.is_some())
            {
                self.cache.remove(i);
            }
            if self.cache.len() >= 8 {
                self.cache.remove(0);
            }
            self.cache.push(snap);
            self.cache.len() - 1
        };
        let s = &mut self.cache[index];
        s.access = at;
        if let Some(details) = &s.detail {
            let pages = s.rows.len().div_ceil(15).max(1);
            let page = page.min(pages - 1);
            let rows = s
                .rows
                .iter()
                .skip(page * 15)
                .take(15)
                .map(|v| serde_json::from_slice::<Value>(v))
                .collect::<serde_json::Result<Vec<_>>>()?;
            return Ok(merge(
                merge(s.common.clone(), details.clone()),
                json!({"page":page,"pages":pages,"pageSize":15,"rows":rows}),
            ));
        }
        let terms: Vec<_> = q.split_whitespace().map(str::to_lowercase).collect();
        let mut matched: Vec<_> = s
            .list
            .iter()
            .filter(|e| {
                let a = &e.value["agent"];
                let filter = scope != "agent"
                    || agent == "all"
                    || if agent == "parent" {
                        a["childCount"].as_u64().unwrap_or(0) > 0
                    } else {
                        a["kind"] == agent
                    };
                filter && terms.iter().all(|term| e.search.contains(term))
            })
            .map(|e| &e.value)
            .collect();
        let field = match sort {
            "recent" => "lastAt",
            "cost" => "amount",
            "output" => "output",
            _ => "tokens",
        };
        let number = |v: &Value| v[field].as_f64().unwrap_or(-1.);
        matched.sort_by(|a, b| {
            number(b)
                .total_cmp(&number(a))
                .then_with(|| b["lastAt"].as_i64().cmp(&a["lastAt"].as_i64()))
                .then_with(|| text(&a["id"]).cmp(text(&b["id"])))
        });
        let pages = matched.len().div_ceil(8).max(1);
        let page = page.min(pages - 1);
        let records: u64 = s
            .list
            .iter()
            .filter_map(|e| e.value["count"].as_u64())
            .sum();
        Ok(merge(
            s.common.clone(),
            json!({"total":s.list.len(),"records":records,"matched":matched.len(),
            "page":page,"pages":pages,"pageSize":8,"rows":matched.into_iter().skip(page*8).take(8).collect::<Vec<_>>()}),
        ))
    }
}
