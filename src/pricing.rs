use crate::model::{DAY, Record, digest, now, read_json, save, save_json, text};
use anyhow::{Context, Result, ensure};
use chrono::NaiveDate;
use regex::Regex;
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    io::Read,
    path::Path,
    sync::{Arc, Mutex},
    time::Duration,
};

const PRICES: &str = "https://developers.openai.com/api/docs/pricing.md";
const RETIRED: &str = "https://developers.openai.com/api/docs/deprecations.md";
pub type Versions = Vec<Arc<Value>>;

fn cells(line: &str) -> Vec<&str> {
    line.trim()
        .trim_matches('|')
        .split('|')
        .map(str::trim)
        .collect()
}
fn price(s: &str) -> Result<Value> {
    if s == "-" {
        return Ok(Value::Null);
    }
    let raw = s.strip_prefix('$').context("invalid rate")?;
    ensure!(
        !raw.is_empty() && raw.chars().all(|c| c.is_ascii_digit() || c == '.'),
        "invalid price"
    );
    let v = raw.parse::<f64>()?;
    ensure!((0.0..=100000.0).contains(&v), "price out of range");
    Ok(if v.fract() == 0.0 {
        json!(v as i64)
    } else {
        json!(v)
    })
}
pub fn parse_prices(md: &str) -> Result<Value> {
    ensure!(md.contains("Prices per 1M tokens."), "missing price unit");
    let legacy = Regex::new(
        r"(?i)Short context:\s*[≤<]=?\s*([\d.]+)K input tokens\.\s*Long context:\s*>\s*([\d.]+)K input tokens\.",
    )?;
    let threshold = if let Some(caps) = legacy.captures(md) {
        ensure!(caps[1] == caps[2], "split thresholds disagree");
        (caps[1].parse::<f64>()? * 1000.) as i64
    } else {
        // The newer Markdown spells out both bounds in whole tokens.
        let prose = md.replace("**", "");
        let pattern = Regex::new(
            r"(?i)use Short for requests with up to ([0-9]{1,3}(?:,[0-9]{3})+|[0-9]+) input tokens(?:, including cached input)?\.\s*Above ([0-9]{1,3}(?:,[0-9]{3})+|[0-9]+) input tokens, Long rates apply",
        )?;
        let caps = pattern.captures(&prose).context("missing threshold")?;
        let short = caps[1].replace(',', "").parse::<i64>()?;
        let long = caps[2].replace(',', "").parse::<i64>()?;
        ensure!(short == long, "split thresholds disagree");
        short
    };
    ensure!(threshold > 0, "invalid threshold");
    let id = Regex::new(r"^[a-z][a-z0-9.-]{1,99}$")?;
    let mut catalog: BTreeMap<String, Value> = BTreeMap::new();
    let mut found = BTreeSet::new();
    let mut tier = None;
    let mut lines = md.lines().peekable();
    while let Some(line) = lines.next() {
        if line.starts_with("### ") || line.starts_with("#### ") {
            let title = line
                .trim_start_matches('#')
                .trim()
                .trim_end_matches(" pricing data");
            tier = match title {
                "Standard" => Some("standard"),
                "Fast" => Some("fast"),
                "Ultrafast" => Some("ultrafast"),
                "Flex" => Some("flex"),
                _ => None,
            };
            continue;
        }
        let Some(tier) = tier else { continue };
        if !line.trim_start().starts_with('|') {
            continue;
        }
        let header = cells(line);
        let bars = cells(lines.next().context("missing separator")?);
        ensure!(
            bars.len() == header.len()
                && bars.iter().all(|s| {
                    let b = s.trim_matches(':');
                    !b.is_empty() && b.bytes().all(|c| c == b'-')
                }),
            "invalid separator"
        );
        let flat = header.len() == 4;
        let retention = header.len() == 11;
        ensure!(
            flat || retention || header.len() == 9,
            "unknown table format"
        );
        ensure!(
            header.iter().collect::<BTreeSet<_>>().len() == header.len(),
            "duplicate price column"
        );
        let mut count = 0;
        while let Some(row) = lines.next_if(|l| l.trim_start().starts_with('|')) {
            let values = cells(row);
            ensure!(values.len() == header.len(), "incomplete row");
            let field = |name: &str| -> Result<&str> {
                header
                    .iter()
                    .position(|s| *s == name)
                    .map(|i| values[i])
                    .context("unrecognized price column")
            };
            let name = field("Model")?.trim_end_matches(" (<272K context length)");
            ensure!(id.is_match(name), "unrecognized model");
            let mut rates = json!({});
            let mut writes = json!({});
            for (group, prefix) in [("short", "Short context"), ("long", "Long context")] {
                if flat {
                    rates[group] = json!([
                        price(field("Input")?)?,
                        price(field("Cached input")?)?,
                        null,
                        price(field("Output")?)?
                    ]);
                    continue;
                }
                let value = |key: &str| price(field(&format!("{prefix} {key}"))?);
                let written = if retention {
                    let (short, long) = (value("30m write")?, value("12h write")?);
                    if !short.is_null() || !long.is_null() {
                        writes[group] = json!({"30m":short,"12h":long});
                    }
                    Value::Null
                } else {
                    value("cache writes")?
                };
                rates[group] = json!([
                    value("input")?,
                    value("cached input")?,
                    written,
                    value("output")?
                ]);
            }
            rates["threshold"] = json!(threshold);
            if writes.as_object().is_some_and(|m| !m.is_empty()) {
                rates["cacheWrites"] = writes;
            }
            ensure!(
                rates["short"][0].is_number() && rates["short"][3].is_number(),
                "missing rate"
            );
            let entry = catalog.entry(name.into()).or_insert_with(|| json!({}));
            ensure!(
                entry[tier].is_null() || entry[tier] == rates,
                "conflicting rates"
            );
            entry[tier] = rates;
            count += 1;
        }
        ensure!(count > 0, "empty price table");
        found.insert(tier);
    }
    ensure!(
        found.len() == 4 && catalog.len() >= 5,
        "incomplete price list"
    );
    Ok(json!(catalog))
}
pub fn parse_deprecations(md: &str) -> Result<Value> {
    ensure!(
        md.starts_with("# Deprecations") && md.contains("Shutdown date"),
        "invalid deprecations"
    );
    let mut items = BTreeMap::<String, Value>::new();
    let names = Regex::new(r"`([a-z][a-z0-9.-]+)`")?;
    let simple = Regex::new(r"^[a-z][a-z0-9.-]+$")?;
    let mut active = false;
    for line in md.lines() {
        if !line.trim_start().starts_with('|') {
            active = false;
            continue;
        }
        let r = cells(line);
        if r.len() < 2 {
            continue;
        }
        if r[0].eq_ignore_ascii_case("shutdown date") && r[1].to_lowercase().contains("model") {
            active = true;
            continue;
        }
        if !active {
            continue;
        }
        let raw = r[0].trim_matches('*');
        let Some(date) = ["%B %e, %Y", "%b %e, %Y", "%Y-%m-%d", "%d %B %Y"]
            .iter()
            .find_map(|pattern| NaiveDate::parse_from_str(raw, pattern).ok())
        else {
            continue;
        };
        let mut ids: Vec<_> = names.captures_iter(r[1]).map(|c| c[1].to_owned()).collect();
        if ids.is_empty() && simple.is_match(r[1]) {
            ids.push(r[1].to_owned());
        }
        for name in ids {
            items.entry(name).or_insert_with(||json!({"shutdownDate":date.to_string(),"replacement":r.get(2).unwrap_or(&"").chars().take(200).collect::<String>()}));
        }
    }
    Ok(json!(items))
}

fn changes(before: Option<&Value>, content: &Value) -> Vec<Value> {
    let Some(old) = before else {
        return vec![json!({"kind":"baseline","model":"首次官方价格基线"})];
    };
    let mut out = Vec::new();
    for name in old["models"].as_object().unwrap().keys() {
        if old["models"][name] != content["models"][name] {
            let kind = if content["models"][name].is_null() {
                "missing"
            } else {
                "changed"
            };
            out.push(json!({"kind":kind,"model":name}));
        }
    }
    for name in content["models"].as_object().unwrap().keys() {
        if old["models"][name].is_null() {
            out.push(json!({"kind":"added","model":name}));
        }
    }
    for (name, value) in content["deprecations"].as_object().unwrap() {
        if old["deprecations"][name] != *value {
            out.push(
                json!({"kind":"deprecation","model":name,"shutdownDate":value["shutdownDate"]}),
            );
        }
    }
    out
}

#[derive(Clone)]
pub struct Prices {
    state: Value,
    pub versions: Versions,
    pub running: bool,
    pub broken: bool,
}
impl Prices {
    pub fn load(dir: &Path) -> Self {
        let mut result = Self {
            state: json!({"schema":1,"versions":[],"nextCheck":0,"sources":{}}),
            versions: vec![],
            running: false,
            broken: false,
        };
        if result.read(dir).is_err() {
            result.broken = true;
            result.state["error"] = json!("本地价格缓存读取或校验失败；请检查价格历史文件。");
        }
        result
    }
    fn read(&mut self, dir: &Path) -> Result<()> {
        let p = dir.join("pricing");
        fs::create_dir_all(p.join("versions"))?;
        fs::create_dir_all(p.join("sources"))?;
        if let Some((state, versions)) = Self::history(dir)? {
            self.state = state;
            self.versions = versions;
        }
        let legacy = p.join("legacy-history.json");
        if !legacy.exists() && dir.join("history.json").exists() {
            save(&legacy, &fs::read(dir.join("history.json"))?)?;
        }
        Ok(())
    }
    // Offline replay must validate the same price snapshots without creating
    // any directories or migrating legacy state.
    pub fn history(dir: &Path) -> Result<Option<(Value, Versions)>> {
        let p = dir.join("pricing");
        if p.join("state.json").exists() {
            let mut versions = Vec::new();
            let state = read_json(&p.join("state.json"))?;
            ensure!(state["schema"] == 1, "invalid schema");
            let id = Regex::new(r"^\d+-[0-9a-f]{16}$")?;
            for m in state["versions"].as_array().context("versions missing")? {
                let key = text(&m["id"]);
                ensure!(id.is_match(key), "invalid version id");
                let v = read_json(&p.join("versions").join(format!("{key}.json")))?;
                let data = json!({"models":v["models"],"deprecations":v["deprecations"]});
                ensure!(
                    v["id"] == key
                        && v["models"].is_object()
                        && v["deprecations"].is_object()
                        && v["observedAt"] == m["observedAt"]
                        && digest(serde_json::to_vec(&data)?) == text(&m["digest"]),
                    "invalid price checksum"
                );
                versions.push(Arc::new(v));
            }
            return Ok(Some((state, versions)));
        }
        Ok(None)
    }
    pub fn status(&self) -> Value {
        let s = &self.state;
        let last = self
            .versions
            .last()
            .map(|v| v.as_ref())
            .unwrap_or(&Value::Null);
        json!({"loaded":true,"running":self.running,"blocked":self.broken,"error":s["error"],"lastAttempt":s["lastAttempt"],
        "lastSuccess":s["lastSuccess"],"nextCheck":s["nextCheck"],"stale":now()-s["lastSuccess"].as_i64().unwrap_or(0)>DAY,
        "manualAvailableAt":s["lastAttempt"].as_i64().unwrap_or(0)+30000,"versionId":last["id"],
        "modelCount":last["models"].as_object().map_or(0,|o|o.len()),"sources":{"pricing":PRICES,"deprecations":RETIRED},
        "effectiveDatePolicy":"observed_forward_only","deprecations":last.get("deprecations").cloned().unwrap_or(json!({})),
        "versions":s["versions"].as_array().into_iter().flatten().rev().take(30).collect::<Vec<_>>(),"versionCount":self.versions.len()})
    }
    pub fn start(shared: &Arc<Mutex<Self>>, dir: &Path, manual: bool) -> bool {
        let mut prices = shared.lock().unwrap();
        let ts = now();
        if prices.running
            || prices.broken
            || ts
                < if manual {
                    prices.state["lastAttempt"].as_i64().unwrap_or(0) + 30000
                } else {
                    prices.state["nextCheck"].as_i64().unwrap_or(0)
                }
        {
            return false;
        }
        prices.running = true;
        prices.state["lastAttempt"] = json!(ts);
        prices.state["nextCheck"] = json!(ts + DAY);
        prices.state["error"] = Value::Null;
        let mut next = prices.clone();
        let shared = shared.clone();
        let p = dir.join("pricing");
        std::thread::spawn(move || {
            let file = p.join("state.json");
            let result = save_json(&file, &next.state)
                .and_then(|_| next.refresh(&p))
                .and_then(|_| save_json(&file, &next.state));
            let mut current = shared.lock().unwrap();
            if result.is_ok() {
                *current = next;
            } else {
                current.state["error"] = json!("官方价表更新未完成，沿用已保存版本。");
                let _ = save_json(&file, &current.state);
            }
            current.running = false;
        });
        true
    }
    fn refresh(&mut self, dir: &Path) -> Result<()> {
        let client = reqwest::blocking::Client::builder()
            .user_agent(concat!("CodexUsageDesk/", env!("CARGO_PKG_VERSION")))
            .redirect(reqwest::redirect::Policy::none())
            .build()?;
        let started = std::time::Instant::now();
        let source = |name: &str, url: &str| -> Result<(String, Value)> {
            let prev = &self.state["sources"][name];
            let mut req = client.get(url).header("Accept", "text/markdown");
            for (k, h) in [("etag", "If-None-Match"), ("modified", "If-Modified-Since")] {
                if let Some(s) = prev[k].as_str() {
                    req = req.header(h, s);
                }
            }
            let remaining = Duration::from_secs(15)
                .checked_sub(started.elapsed())
                .context("timeout")?;
            let resp = req.timeout(remaining).send()?;
            if resp.status().as_u16() == 304 {
                let hash = text(&prev["digest"]);
                ensure!(
                    hash.len() == 64 && hash.bytes().all(|c| c.is_ascii_hexdigit()),
                    "invalid digest"
                );
                let body = fs::read_to_string(dir.join("sources").join(format!("{hash}.md")))?;
                ensure!(digest(&body) == hash, "source checksum mismatch");
                return Ok((body, prev.clone()));
            }
            ensure!(resp.status().is_success(), "source unavailable");
            let header = |name: &str| {
                resp.headers()
                    .get(name)
                    .and_then(|v| v.to_str().ok())
                    .map(str::to_owned)
            };
            let (etag, modified) = (header("etag"), header("last-modified"));
            let mut data = String::new();
            resp.take(2_097_153).read_to_string(&mut data)?;
            ensure!(
                data.len() <= 2_097_152 && !data.trim_start().starts_with('<'),
                "invalid pricing response"
            );
            let hash = digest(data.as_bytes());
            let path = dir.join("sources").join(format!("{hash}.md"));
            if !path.exists() {
                save(&path, data.as_bytes())?;
            }
            Ok((
                data,
                json!({"url":url,"digest":hash,"etag":etag,"modified":modified}),
            ))
        };
        let (rates, rm) = source("pricing", PRICES)?;
        let (retired, dm) = source("deprecations", RETIRED)?;
        let content =
            json!({"models":parse_prices(&rates)?,"deprecations":parse_deprecations(&retired)?});
        let prior = self.versions.last().map(|v| v.as_ref());
        let changes = changes(prior, &content);
        if let Some(old) = prior {
            ensure!(
                changes.iter().filter(|v| v["kind"] == "missing").count()
                    <= 3.max(old["models"].as_object().unwrap().len() / 4),
                "many missing models"
            );
        }
        let sources = json!({"pricing":rm,"deprecations":dm});
        if !changes.is_empty()
            || prior.is_some_and(|v| v["deprecations"] != content["deprecations"])
        {
            let hash = digest(serde_json::to_vec(&content)?);
            let at = now();
            let id = format!("{at}-{}", &hash[..16]);
            let version = json!({"schema":1,"id":id,"digest":hash,"observedAt":at,"effectiveAt":null,"effectiveDatePolicy":"observed_forward_only",
                "models":content["models"],"deprecations":content["deprecations"],"sources":sources,"changes":changes});
            save_json(&dir.join("versions").join(format!("{id}.json")), &version)?;
            self.state["versions"].as_array_mut().unwrap().push(json!({"id":id,"digest":hash,"observedAt":at,"effectiveAt":null,"modelCount":content["models"].as_object().unwrap().len(),"changes":changes}));
            self.versions.push(Arc::new(version));
        }
        self.state["sources"] = sources;
        self.state["lastSuccess"] = json!(now());
        Ok(())
    }
}

// One reference basis for Codex, independent of prompt length. Keep the
// version, tier and write retention that applied to the original request.
fn parts(usage: &Value, rates: &Value) -> Result<Vec<Value>, &'static str> {
    let ctx = "short";
    let row = &rates[ctx];
    let get = |k: &str| usage[k].as_u64().ok_or("invalid_usage");
    let (input, cached, output) = (get("input")?, get("cached")?, get("output")?);
    let writes = &rates["cacheWrites"][ctx];
    let written = usage["written"].as_u64();
    if row[0].is_null() || row[3].is_null() {
        return Err("context_rate_not_listed");
    }
    if written.is_none() && (!row[2].is_null() || writes.is_object()) {
        return Err("cache_write_count_missing");
    }
    let write_count = written.unwrap_or(0);
    let write_price = if write_count > 0 && writes.is_object() {
        writes
            .get(text(&usage["cacheWriteTtl"]))
            .ok_or("cache_write_ttl_missing")?
    } else {
        &row[2]
    };
    let fresh = input
        .checked_sub(cached)
        .and_then(|n| n.checked_sub(write_count))
        .ok_or("invalid_usage")?;
    let mut result = vec![];
    for (key, tokens, rate) in [
        ("fresh", Some(fresh), &row[0]),
        ("cached", Some(cached), &row[1]),
        ("written", written, write_price),
        ("output", Some(output), &row[3]),
    ] {
        if tokens.unwrap_or(0) > 0 && !rate.is_number() {
            return Err("cache_rate_not_listed");
        }
        let amount = tokens.unwrap_or(0) as f64 * rate.as_f64().unwrap_or(0.) / 1e6;
        result.push(json!({"key":key,"tokens":tokens,"rate":rate,"amount":amount}));
    }
    Ok(result)
}
fn base_total(details: &[Value]) -> f64 {
    details
        .iter()
        .map(|p| p["tokens"].as_u64().unwrap_or(0) as f64 * p["rate"].as_f64().unwrap_or(0.))
        .sum::<f64>()
        / 1e6
}
pub fn quote(r: &Record, versions: &Versions) -> Value {
    let at = r.requested_at.unwrap_or(r.at);
    let version = versions
        .iter()
        .rev()
        .find(|v| v["observedAt"].as_i64().is_some_and(|t| t <= at));
    let mut usage =
        json!({"input":r.input,"cached":r.cached,"written":r.written,"output":r.output});
    if let Some(ttl) = &r.cache_write_ttl {
        usage["cacheWriteTtl"] = json!(ttl);
    }
    let mut c = json!({"amount":null,"reason":null,"versionId":version.map(|v|&v["id"]),"model":r.model,"requestedAt":at,"usage":usage});
    let result = (|| -> Result<Value, &str> {
        let v = version.ok_or("historical_price_unavailable")?;
        let model = v["models"].get(&r.model).ok_or("model_not_listed")?;
        let assumed = matches!(r.tier.as_str(), "" | "unknown" | "auto");
        let tier = match r.tier.as_str() {
            "" | "auto" | "unknown" | "standard" | "default" => "standard",
            "priority" | "fast" => "fast",
            "flex" => "flex",
            "ultrafast" => "ultrafast",
            _ => return Err("tier_not_listed"),
        };
        let rates = model.get(tier).ok_or("tier_not_listed")?;
        let long = r.input > rates["threshold"].as_u64().unwrap_or(272000);
        // Length is a descriptive flag only. It never selects another price.
        let details = parts(&usage, rates)?;
        Ok(
            json!({"basis":"base","amount":base_total(&details),"cachedAmount":details[1]["amount"],"assumedTier":assumed,"tier":tier,"long":long,"effectiveDateUnconfirmed":true}),
        )
    })();
    match result {
        Ok(v) => c
            .as_object_mut()
            .unwrap()
            .extend(v.as_object().unwrap().clone()),
        Err(e) => c["reason"] = json!(e),
    }
    c
}
// Also used by read-only replays before a desktop upgrade. A missing
// version must never turn a legacy surcharge into a subscription estimate.
pub fn normalize_base(c: &mut Value, versions: &Versions) {
    if c["basis"] == "base"
        || c["source"] == "agent"
        || (!c["amount"].is_number() && c["basis"] != "base_pending")
    {
        return;
    }
    let details = charge_basis(c, versions)
        .ok_or("breakdown_version_missing")
        .and_then(|(_, rates, usage)| parts(&usage, rates));
    match details {
        Ok(items) => {
            if c["long"] != false || c["amount"].is_null() {
                c["amount"] = json!(base_total(&items));
            }
            c["basis"] = json!("base");
            c["cachedAmount"] = items[1]["amount"].clone();
            c["reason"] = Value::Null;
        }
        Err(_) if c["long"] == false => {
            // The stored total already used base rates.
            c["basis"] = json!("base");
        }
        Err(reason) => {
            c["amount"] = Value::Null;
            c["basis"] = json!("base_pending");
            c["reason"] = json!(reason);
        }
    }
}
fn charge_basis<'a>(c: &Value, versions: &'a Versions) -> Option<(&'a Value, &'a Value, Value)> {
    let v = versions.iter().find(|v| v["id"] == c["versionId"])?;
    let rates = &v["models"][text(&c["model"])][text(&c["tier"])];
    let mut usage = c["usage"].clone();
    if usage.is_object() && usage["cacheWriteTtl"].is_null() {
        usage["cacheWriteTtl"] = c["cacheWriteTtl"].clone();
    }
    Some((v, rates, usage))
}
pub fn explain(c: &Value, versions: &Versions) -> Value {
    let unavailable =
        |reason: &str| json!({"available":false,"reason":reason,"amount":c["amount"]});
    let Some(amount) = c["amount"].as_f64() else {
        return unavailable(c["reason"].as_str().unwrap_or("pricing_pending"));
    };
    if c["source"] == "agent" {
        return unavailable("reported_cost");
    }
    let Some((v, rates, usage)) = charge_basis(c, versions) else {
        return unavailable("breakdown_version_missing");
    };
    if rates.is_null() || !c["long"].is_boolean() {
        return unavailable("breakdown_basis_missing");
    }
    let items = match parts(&usage, rates) {
        Ok(v) => v,
        Err(e) => return unavailable(e),
    };
    let sum = items
        .iter()
        .filter_map(|v| v["amount"].as_f64())
        .sum::<f64>();
    if (sum - amount).abs() > 1e-10f64.max(amount.abs() * 1e-10) {
        return unavailable("breakdown_amount_mismatch");
    }
    json!({"available":true,"amount":amount,"versionId":v["id"],"observedAt":v["observedAt"],"tier":c["tier"],"long":c["long"],"assumedTier":c["assumedTier"]==true,"parts":items})
}
