//! Shared weekly allowance, computed exclusively from local evidence.
//! The spend model never writes to either the ledger or the account.
mod fit;
mod source;
#[cfg(test)]
mod tests;
use crate::{
    App,
    model::{Config, DAY, now},
    pricing::{Prices, Versions},
};
use anyhow::{Result, ensure};
use serde_json::{Value, json};
use source::{Account, Index, Plan, Reading};
use std::sync::{Arc, Mutex, atomic::Ordering};
const WEEK: i64 = 7 * DAY;
const DRIFT: i64 = 180_000;
type Intervals = Vec<(i64, i64)>;

fn cycles(readings: &[Reading]) -> Vec<Vec<Reading>> {
    let mut out = Vec::<Vec<Reading>>::new();
    for &r in readings {
        if let Some(c) = out.last_mut() {
            let head = c[0];
            let prev = *c.last().unwrap();
            if r.reset < head.reset - DRIFT {
                continue;
            }
            if (head.reset - r.reset).abs() <= DRIFT
                && (r.plan == head.plan || r.plan == Plan::Unknown || head.plan == Plan::Unknown)
            {
                // Missing labels in parallel sessions do not mean a new plan.
                if head.plan == Plan::Unknown {
                    c[0].plan = r.plan;
                }
                // A lower delayed reading cannot reopen an exhausted meter.
                if r.pct >= prev.pct && (r.pct != prev.pct || r.at > prev.at) {
                    c.push(r);
                }
                continue;
            }
            if r.at <= prev.at {
                continue;
            }
        }
        out.push(vec![r])
    }
    out
}

// Match both endpoints before subtracting. A gap is a residual, not a
// product identifier. One percentage point is the combined rounding
// uncertainty of two integer observations, not a confidence interval.
fn residual(cycle: &[Reading], sum: &[(i64, f64)], full: Option<f64>) -> Option<Value> {
    let capacity = full?;
    let first = cycle.first()?;
    let last = cycle.iter().rev().find(|r| r.pct < 100.)?;
    let delta = last.pct - first.pct;
    if delta < 5. || last.at <= first.at || capacity <= 0. {
        return None;
    }
    let cumulative = |at| {
        sum.partition_point(|(t, _)| *t <= at)
            .checked_sub(1)
            .map_or(0., |i| sum[i].1)
    };
    let local = cumulative(last.at) - cumulative(first.at);
    let step = capacity / 100.;
    let gap = delta * step - local;
    if gap < -step {
        return None;
    }
    Some(
        json!({"from":first.at,"to":last.at,"local":local,"total":delta*step,
        "net":gap.max(0.),"low":(gap-step).max(0.),"high":(gap+step).max(0.)}),
    )
}

fn report(
    a: &Account<'_>,
    unscoped: bool,
    other: &[i64],
    failed: usize,
    intervals: &[(i64, i64)],
    at: i64,
) -> Value {
    let groups = cycles(&a.readings);
    let mut history = Vec::<(Plan, String, f64)>::new();
    let mut rows = Vec::new();
    let mut earliest = at - 30 * DAY;
    for (i, cycle) in groups.iter().enumerate() {
        let first = cycle[0];
        let latest = *cycle.last().unwrap();
        let plan = first.plan;
        let start = (first.reset - WEEK).min(first.at).max(earliest);
        let mut end = first.reset;
        if let Some(next) = groups.get(i + 1).map(|c| c[0]) {
            // An early reset ends the old cycle even if the last percentage
            // never reached 100. Never assign a response to two cycles.
            end = end.min((next.reset - WEEK).max(latest.at + 1).min(next.at));
        }
        earliest = end;
        if end <= start {
            continue;
        }
        let active = i + 1 == groups.len() && at < end;
        let cutoff = at.min(end - 1);
        let spent = &a.spend[a.spend.partition_point(|r| r.request.at < start)
            ..a.spend.partition_point(|r| r.request.at <= cutoff)];
        let mut subtotal = 0.;
        let (mut base_usd, mut base_count) = (0., 0);
        let (mut missing, mut assumed) = (0, 0);
        let mut sum = Vec::new();
        let mut models = std::collections::BTreeSet::new();
        let mut bad = other
            .iter()
            .copied()
            .filter(|t| *t >= start && *t <= cutoff)
            .collect::<Vec<_>>();
        for r in spent {
            let (credit, uncertain) = r.cost(plan);
            if let Some(v) = credit {
                subtotal += v
            } else {
                missing += 1;
                bad.push(r.request.at)
            }
            if uncertain {
                assumed += 1
            }
            if let Some(base) = r.usd {
                base_usd += base;
                base_count += 1;
            }
            models.insert(r.request.model.as_str());
            sum.push((r.request.at, subtotal));
        }
        let model = if models.len() == 1 {
            *models.first().unwrap()
        } else {
            ""
        };
        let edges = fit::edges(cycle, &sum, &a.activity);
        let applicable = intervals
            .iter()
            .filter_map(|&(l, r)| {
                let from = l.max(start);
                let to = r.min(end);
                (from < to).then_some((from, to))
            })
            .collect::<Vec<_>>();
        let mut est = fit::estimate(&edges, &applicable, &bad);
        let unpriced = spent.len() == missing;
        let incomplete =
            failed > 0 || missing > 0 || unscoped || plan == Plan::Other || plan == Plan::Unknown;
        if incomplete || unpriced {
            est.full = None;
        }
        let reason = if incomplete
            || unpriced
            || assumed > 0
            || first.pct > 5.
            || first.reset - WEEK < at - 30 * DAY
        {
            "incomplete"
        } else if est.split.is_some() {
            "split"
        } else if models.len() != 1 {
            "models"
        } else if latest.pct - first.pct < 30. {
            "short"
        } else if est.full.is_none() {
            "pending"
        } else {
            "used"
        };
        let mut method = if est.full.is_none() {
            "pending"
        } else if est.calibrated {
            "manual"
        } else if est.split.is_some() {
            "segment"
        } else if est.mixed {
            "shared"
        } else {
            "local"
        };
        let mut references = 0;
        if active
            && method == "pending"
            && !est.calibrated
            && !incomplete
            && assumed == 0
            && !model.is_empty()
            && latest.pct < 5.
            && first.pct <= 1.
        {
            let previous = history
                .iter()
                .rev()
                .filter(|(p, m, _)| p == &plan && m == model)
                .take(6)
                .map(|(_, _, v)| *v)
                .collect::<Vec<_>>();
            if previous.len() >= 2 {
                references = previous.len();
                est.full = Some(previous.iter().sum::<f64>() / references as f64);
                method = "history";
            }
        }
        if !active
            && reason == "used"
            && let Some(full) = est.full
        {
            history.push((plan, model.to_owned(), full));
        }
        let last_step = cycle.iter().find(|r| r.pct == latest.pct).unwrap().at;
        let after = spent
            .iter()
            .rev()
            .take_while(|r| r.request.at > last_step)
            .filter_map(|r| r.cost(plan).0)
            .sum::<f64>();
        let remaining = if latest.pct >= 100. {
            Some(0.)
        } else {
            est.full.map(|f| {
                let by_reading = (f * (1. - latest.pct / 100.) - after).max(0.);
                if method == "history" {
                    by_reading.min((f - subtotal).max(0.))
                } else {
                    by_reading
                }
            })
        };
        let shared = if est.split.is_none() && !incomplete && assumed == 0 && method != "history" {
            residual(cycle, &sum, est.full)
        } else {
            None
        };
        rows.push(json!({
            "shared":shared,
            "start":start,"end":end,"active":active,"early":end<first.reset-DRIFT,
            "observedAt":latest.at,"plan":plan.label(),"usedPercent":latest.pct,
            "model":model,"models":models.len(),"requests":spent.len(),"unpriced":missing,"assumed":assumed,
            "credits":(!unpriced).then_some(subtotal),
            "baseUsd":(base_count>0).then_some(base_usd),"baseUsdCount":base_count,
            "full":est.full,"remaining":remaining,"method":method,"steps":est.steps,
            "median":est.median,"split":est.split,"references":references,
            "history":if active{"active"}else{reason},"activity":a.activity.iter().any(|(l,r)|*l<end&&*r>=start),
            "unscoped":unscoped,"calibrating":est.calibrated,"incomplete":incomplete
        }));
    }
    rows.reverse();
    let active = rows.first().filter(|r| r["active"] == true).cloned();
    json!({"at":at,"current":active,"cycles":rows,"failedFiles":failed,"windowDays":30,"rateDate":"2026-12-29"})
}

impl Index {
    fn calculate(
        &mut self,
        cfg: &Config,
        versions: &Versions,
        intervals: &[(i64, i64)],
        stop: &dyn Fn() -> bool,
    ) -> Result<Value> {
        let at = now();
        let (accounts, failed) = self.scan(cfg, versions, at, stop)?;
        let Some((id, a)) = accounts
            .iter()
            .filter(|(_, a)| !a.readings.is_empty())
            .max_by_key(|(k, a)| (a.readings.last().unwrap().at, !k.is_empty()))
        else {
            return Ok(
                json!({"at":at,"current":null,"cycles":[],"failedFiles":failed,"windowDays":30}),
            );
        };
        let other = accounts
            .iter()
            .filter(|(k, _)| *k != id)
            .flat_map(|(_, a)| {
                a.spend
                    .iter()
                    .map(|r| r.request.at)
                    .chain(a.readings.iter().map(|r| r.at))
            })
            .collect::<Vec<_>>();
        Ok(report(a, id.is_empty(), &other, failed, intervals, at))
    }
}

// A single lazy worker owns the in-memory scan cache. The HTTP/UI thread
// never waits on log I/O. Expensive scans are coalesced across views.
#[derive(Default)]
pub struct Cache {
    index: Mutex<Index>,
    state: Mutex<State>,
}
#[derive(Default)]
struct State {
    intervals: Intervals,
    latest: Value,
    running: bool,
    error: bool,
    updated: i64,
    watch_until: i64,
}
impl Cache {
    pub fn watching(&self, at: i64) -> bool {
        self.state.lock().unwrap().watch_until > at
    }
    pub fn hint(&self, window: &Value, at: i64, watch: bool) -> Option<f64> {
        let mut state = self.state.lock().unwrap();
        if watch {
            state.watch_until = at + 5000
        }
        let c = &state.latest["current"];
        let reset = window["resetAt"].as_f64()? * 1000.;
        if c["active"] != true
            || (reset - c["end"].as_i64()? as f64).abs() > DRIFT as f64
            || reset <= at as f64
            || at - c["observedAt"].as_i64()? > 900_000
            || c["usedPercent"].as_f64()? != window["usedPercent"].as_f64()?
        {
            return None;
        }
        c["remaining"].as_f64()
    }
    pub fn snapshot(&self) -> Value {
        let state = self.state.lock().unwrap();
        json!({"result":state.latest,"running":state.running,"error":state.error,
            "calibration":state.intervals.first()})
    }
    pub fn request(app: &Arc<App>, change: Option<Intervals>, refresh: bool) {
        let mut s = app.weekly.state.lock().unwrap();
        if let Some(ranges) = change
            && ranges != s.intervals
        {
            s.intervals = ranges;
            s.latest = Value::Null;
            s.updated = 0;
        }
        if s.running
            || (!refresh && now() - s.updated < 15_000)
            || app.closing.load(Ordering::Relaxed)
        {
            return;
        }
        s.running = true;
        let app = app.clone();
        tokio::task::spawn_blocking(move || {
            loop {
                let intervals = app.weekly.state.lock().unwrap().intervals.clone();
                let value = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    let versions = app.prices.lock().unwrap().versions.clone();
                    app.weekly
                        .index
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .calculate(&app.cfg, &versions, &intervals, &|| {
                            app.closing.load(Ordering::Relaxed)
                        })
                }));
                let mut state = app.weekly.state.lock().unwrap();
                if intervals != state.intervals && !app.closing.load(Ordering::Relaxed) {
                    continue;
                }
                state.updated = now();
                state.running = false;
                match value {
                    Ok(Ok(v)) => {
                        state.latest = v;
                        state.error = false
                    }
                    _ => {
                        state.error = true;
                        state.latest = Value::Null;
                    }
                }
                break;
            }
        });
    }
}
pub fn interval(a: i64, b: i64) -> Result<Intervals> {
    ensure!(
        a > 0 && b > a && b <= now() && b - a <= 30 * DAY,
        "invalid_query"
    );
    Ok(vec![(a, b)])
}

pub fn offline(cfg: &Config, args: &[String]) -> Result<()> {
    let mut intervals = Vec::new();
    let mut args = args.iter();
    let parse = |s: Option<&String>| -> Result<i64> {
        Ok(chrono::DateTime::parse_from_rfc3339(s.map_or("", String::as_str))?.timestamp_millis())
    };
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--local-codex" | "--dump-live-summary" => {}
            "--codex-only" => intervals.extend(interval(parse(args.next())?, parse(args.next())?)?),
            _ => anyhow::bail!("unknown local replay option"),
        }
    }
    let versions = Prices::history(&cfg.state)
        .ok()
        .flatten()
        .map(|(_, v)| v)
        .unwrap_or_default();
    let result = Index::default().calculate(cfg, &versions, &intervals, &|| false)?;
    println!("{result}");
    Ok(())
}
