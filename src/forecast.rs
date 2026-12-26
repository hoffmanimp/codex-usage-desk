//! Local quota forecasts. A sample is a balance reading, never a token or a charge.
use crate::model::{DAY, text, valid_id};
use rusqlite::Connection;
use serde_json::{Value, json};
use std::collections::{BTreeMap, VecDeque};

const MINUTE: i64 = 60_000;
const RESET_SKEW: i64 = 3 * MINUTE;
const WINDOWS: [i64; 2] = [300, 10080];
pub const SHORT: &[i64] = &[15, 30, 60, 120, 300];
pub const WEEK: &[i64] = &[15, 30, 60, 120, 180, 360, 720, 1440];

#[derive(Clone, Copy, Debug)]
struct Point {
    at: i64,
    used: f64,
    reset: i64,
}

fn point(w: &Value, time: i64) -> Option<(usize, Point)> {
    let minutes = w["minutes"].as_f64()?;
    let slot = WINDOWS.iter().position(|&n| n as f64 == minutes)?;
    let at = w["observedAt"].as_i64().unwrap_or(time);
    let reset = (w["resetAt"].as_f64()? * 1000.) as i64;
    let used = w["usedPercent"].as_f64()?;
    (at > 0
        && at <= time
        && reset > at
        && reset - at <= WINDOWS[slot] * MINUTE + RESET_SKEW
        && (0.0..=100.0).contains(&used))
    .then_some((slot, Point { at, used, reset }))
}

// Log and account samples have distinct owners. The latter never touch SQLite.
#[derive(Default, Clone)]
pub struct Series(BTreeMap<String, [VecDeque<Point>; 2]>);

impl Series {
    pub fn load(db: &Connection, now: i64) -> rusqlite::Result<Self> {
        let mut series = Self::default();
        let mut stmt = db.prepare(
            "SELECT * FROM (SELECT at, data FROM quota_observations
             WHERE at BETWEEN ? AND ? ORDER BY at DESC LIMIT 20000) ORDER BY at",
        )?;
        let mut rows = stmt.query([now - DAY, now])?;
        while let Some(row) = rows.next()? {
            let at = row.get(0)?;
            if let Ok(q) = serde_json::from_str::<Value>(&row.get::<_, String>(1)?) {
                series.add(&q, at);
            }
        }
        Ok(series)
    }

    pub fn add(&mut self, q: &Value, time: i64) {
        let id = text(&q["limitId"]);
        if !valid_id(id, 120)
            || id == "unidentified"
            || (self.0.len() >= 32 && !self.0.contains_key(id))
        {
            return;
        }
        for w in [&q["primary"], &q["secondary"]] {
            if let Some((slot, p)) = point(w, time) {
                let row = &mut self.0.entry(id.into()).or_default()[slot];
                if let Some(last) = row.back_mut() {
                    if p.at <= last.at {
                        continue;
                    }
                    if p.at / MINUTE == last.at / MINUTE {
                        *last = p;
                        continue;
                    }
                }
                let cutoff = p.at - if slot == 0 { 300 * MINUTE } else { DAY };
                while row.front().is_some_and(|x| x.at < cutoff) {
                    row.pop_front();
                }
                row.push_back(p);
            }
        }
    }

    pub fn attach(&self, status: &mut Value, account: &Self, now: i64) {
        for q in status["buckets"].as_array_mut().into_iter().flatten() {
            for key in ["primary", "secondary"] {
                if let Some(estimates) = self.estimates(q, &q[key], account, now, None) {
                    q[key]["forecasts"] = estimates;
                }
            }
        }
    }

    // The taskbar requests one lookback directly from the same readings as the
    // overview, including while its main WebView is suspended or minimized.
    pub fn estimates(
        &self,
        q: &Value,
        w: &Value,
        account: &Self,
        now: i64,
        requested: Option<i64>,
    ) -> Option<Value> {
        let id = text(&q["limitId"]);
        let (slot, current) = point(w, q["time"].as_i64()?)?;
        if id == "unidentified" || current.at > now || current.reset <= now {
            return None;
        }
        let ranges = if slot == 0 { SHORT } else { WEEK };
        let max_age = requested.unwrap_or(*ranges.last()?) * MINUTE;
        let mut by_minute = BTreeMap::new();
        for rows in [self.0.get(id), account.0.get(id)].into_iter().flatten() {
            // Include an extra reading for the jump detector at the boundary.
            let start = rows[slot]
                .partition_point(|p| current.at - p.at > max_age)
                .saturating_sub(1);
            for &p in rows[slot].iter().skip(start) {
                if p.at < current.at {
                    let prev = by_minute.entry(p.at / MINUTE).or_insert(p);
                    if p.at > prev.at {
                        *prev = p;
                    }
                }
            }
        }
        by_minute.insert(current.at / MINUTE, current);
        let samples: Vec<_> = by_minute.into_values().collect();
        let estimate = |minutes| {
            let f = fit(&samples, minutes, slot == 0);
            json!({"minutes":minutes,"perHour":f.rate,"spanMs":f.span,"adjusted":f.adjusted})
        };
        match requested {
            Some(n) => ranges.contains(&n).then(|| estimate(n)),
            None => Some(Value::Array(ranges.iter().copied().map(estimate).collect())),
        }
    }
}

// A wall-clock slope avoids weighting busy periods by the number of log entries.
// Never cross a reset or a balance correction. The service reports rounded
// percentages and concurrent sessions can briefly disagree by a point or two.
#[derive(Default)]
struct Trend {
    rate: Option<f64>,
    span: i64,
    adjusted: bool,
}

fn pace(start: Point, end: Point) -> f64 {
    (end.used - start.used).max(0.) * 3_600_000. / (end.at - start.at) as f64
}

fn fit(samples: &[Point], minutes: i64, short: bool) -> Trend {
    let Some(&end) = samples.last() else {
        return Trend::default();
    };
    let mut first = samples.len() - 1;
    let mut adjusted = false;
    while first > 0 {
        let (a, b) = (samples[first - 1], samples[first]);
        if end.at - a.at > minutes * MINUTE || (a.reset - end.reset).abs() > RESET_SKEW {
            break;
        }
        // A step in the reported percentage need not represent work. Isolate
        // one-off jumps but keep consistently fast runs, regardless of tier.
        let jump = b.used - a.used >= 8.
            && b.at - a.at <= 6 * MINUTE
            && (first < 2 || pace(samples[first - 2], a) * 3. < pace(a, b));
        if jump || a.used > b.used + 2. || a.used > end.used + 2. {
            adjusted = true;
            break;
        }
        first -= 1;
    }
    let mut start = samples[first];
    // On a short window the same workload can consume a different fraction
    // after a limit change. Trust a clearly different recent pace if both
    // sides are supported by multiple readings, beyond rounding noise.
    if short && end.at - start.at >= 30 * MINUTE {
        let recent = first + samples[first..].partition_point(|p| end.at - p.at > 20 * MINUTE);
        let pivot = samples[recent];
        if recent >= first + 2
            && samples.len() - recent >= 3
            && pivot.at - start.at >= 15 * MINUTE
            && end.at - pivot.at >= 10 * MINUTE
        {
            let (before, after) = (pace(start, pivot), pace(pivot, end));
            if before.max(after) >= 3. * before.min(after) && (before - after).abs() >= 12. {
                start = pivot;
                adjusted = true;
            }
        }
    }
    let span = end.at - start.at;
    let rate = (samples.len() - first >= 3 && span >= 10 * MINUTE).then(|| pace(start, end));
    Trend {
        rate,
        span,
        adjusted,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    const NOW: i64 = 1_800_000_000_000;

    fn points(values: &[f64]) -> Vec<Point> {
        values
            .iter()
            .enumerate()
            .map(|(i, &used)| Point {
                at: NOW + i as i64 * 5 * MINUTE,
                used,
                reset: NOW + 180 * MINUTE,
            })
            .collect()
    }

    #[test]
    fn quota_pace_uses_elapsed_time_and_only_the_selected_range() {
        let mut data = points(&[10., 11., 12., 13., 14., 16., 18.]);
        assert_eq!(fit(&data[..2], 60, false).rate, None);
        assert_eq!(fit(&data, 15, false).rate, Some(20.));
        assert_eq!(fit(&data, 60, false).rate, Some(16.));
        data[0].reset += 2_000;
        assert_eq!(fit(&data, 60, false).rate, Some(16.));
        data[5].reset += 4 * MINUTE;
        assert_eq!(fit(&data, 60, false).rate, None);
        assert_eq!(fit(&points(&[15., 14., 15.]), 15, true).rate, Some(0.));
    }

    #[test]
    fn isolates_same_cycle_rebaselines_and_sustained_changes_in_pace() {
        for before in [2., 80.] {
            let data = points(&[before, before + 1., before + 2., 40., 41., 42.]);
            let paused = fit(&data[..5], 120, true);
            assert!(paused.adjusted && paused.rate.is_none());
            assert_eq!(fit(&data, 120, true).rate, Some(12.));
        }
        let fast = fit(
            &points(&[1., 2., 3., 4., 5., 10., 15., 20., 25.]),
            120,
            true,
        );
        assert!(fast.adjusted);
        assert_eq!((fast.span, fast.rate), (20 * MINUTE, Some(60.)));
        let slow = fit(
            &points(&[1., 6., 11., 16., 21., 22., 23., 24., 25.]),
            120,
            true,
        );
        assert!(slow.adjusted);
        assert_eq!(slow.rate, Some(12.));
        assert_eq!(
            fit(&points(&[0., 10., 20., 30., 40.]), 120, true).rate,
            Some(120.)
        );
    }

    fn event(at: i64, used: f64) -> Value {
        json!({"time":at,"limitId":"codex","primary":{"minutes":10080,
            "resetAt":NOW/1000+86400,"usedPercent":used}})
    }
    #[test]
    fn duration_bucket_and_original_reading_time_survive_a_slot_change() {
        let mut accounts = Series::default();
        let mut logs = Series::default();
        for i in 0..3 {
            let at = NOW + i * 5 * MINUTE;
            let mut q = event(at, 10. + i as f64);
            logs.add(&q, at);
            q["limitId"] = json!("different");
            q["primary"]["usedPercent"] = json!(90.);
            logs.add(&q, at + 2_000);
            let short = json!({"limitId":"codex","secondary":{"minutes":300,
                 "resetAt":NOW/1000+3600,"usedPercent":i*4}});
            accounts.add(&short, at);
        }
        let now = NOW + 15 * MINUTE;
        let week = event(now, 13.);
        let mut status = json!({"buckets":[{"time":now,"limitId":"codex",
            "primary":{"minutes":300,"resetAt":NOW/1000+3600,"usedPercent":8,"observedAt":NOW+10*MINUTE},
            "secondary":week["primary"]}]});
        logs.attach(&mut status, &accounts, now);
        let b = &status["buckets"][0];
        assert_eq!(b["primary"]["forecasts"][0]["perHour"], 48.);
        assert_eq!(b["secondary"]["forecasts"][0]["perHour"], 12.);
        let mut single = json!({"buckets":[week]});
        logs.attach(&mut single, &accounts, now);
        assert!(single["buckets"][0]["secondary"].is_null());
    }

    #[test]
    fn startup_restores_numeric_history_only_and_rejects_invalid_windows() {
        let db = Connection::open_in_memory().unwrap();
        db.execute(
            "CREATE TABLE quota_observations(bucket TEXT,at INTEGER,data TEXT)",
            [],
        )
        .unwrap();
        for i in 0..3 {
            let t = NOW + i * 5 * MINUTE;
            let q = event(t, 4. + i as f64);
            db.execute(
                "INSERT INTO quota_observations VALUES('codex',?,?)",
                rusqlite::params![t, q.to_string()],
            )
            .unwrap();
        }
        let now = NOW + 10 * MINUTE;
        let logs = Series::load(&db, now).unwrap();
        let mut status = json!({"buckets":[event(now,6.)]});
        logs.attach(&mut status, &Series::default(), now);
        assert_eq!(
            status["buckets"][0]["primary"]["forecasts"][0]["perHour"],
            12.
        );
        for reset in [Value::Null, json!(NOW / 1000), json!(NOW / 1000 + 999999)] {
            let mut q = event(now, 9.);
            q["primary"]["resetAt"] = reset;
            let mut s = json!({"buckets":[q]});
            logs.attach(&mut s, &Series::default(), now);
            assert!(s["buckets"][0]["primary"].get("forecasts").is_none());
        }
    }
}
