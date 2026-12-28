//! One account-query schedule per dashboard. Data polling and the taskbar
//! renderer do not start their own timers or spawn any Codex processes.
use crate::{
    Mode,
    model::{now, read_json, save_json},
    quota,
};
use anyhow::{Result, ensure};
use serde_json::{Value, json};
use std::{fs, path::Path};

const DEFAULT_MINUTES: u32 = 5;
const PREFERENCES: &str = "quota-refresh.json";
const MINUTE: i64 = 60_000;
const MAX_DELAY: i64 = 60 * MINUTE;

pub fn valid(minutes: u32) -> bool {
    matches!(minutes, 0 | 1 | 3 | 5 | 10 | 30)
}

#[derive(Default)]
enum Viewer {
    #[default]
    Idle,
    Browser(Mode, i64),
    #[cfg(windows)]
    Desktop(Mode, String),
}

pub struct Schedule {
    minutes: u32,
    due: Option<i64>,
    failures: u32,
    config_error: bool,
    viewer: Viewer,
}
impl Default for Schedule {
    fn default() -> Self {
        Self::new(DEFAULT_MINUTES, now())
    }
}
impl Schedule {
    fn new(minutes: u32, at: i64) -> Self {
        Self {
            minutes,
            due: (minutes != 0).then_some(at + minutes as i64 * MINUTE),
            failures: 0,
            config_error: false,
            viewer: Viewer::Idle,
        }
    }

    pub fn load(dir: &Path) -> Self {
        let file = dir.join(PREFERENCES);
        let meta = match fs::symlink_metadata(&file) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Self::default(),
            result => result.ok(),
        };
        if meta.is_some_and(|m| m.is_file() && m.len() <= 1024)
            && let Ok(v) = read_json(&file)
            && v["version"] == 1
            && let Some(n) = v["minutes"]
                .as_u64()
                .and_then(|x| u32::try_from(x).ok())
                .filter(|n| valid(*n))
        {
            return Self::new(n, now());
        }
        // Do not turn a possibly manual-only installation back on after an I/O error.
        Self {
            config_error: true,
            ..Self::new(0, now())
        }
    }

    pub fn set(&mut self, dir: &Path, minutes: u32) -> Result<()> {
        ensure!(valid(minutes), "invalid_query");
        if self.minutes != minutes || self.config_error {
            save_json(
                &dir.join(PREFERENCES),
                &json!({"version":1,"minutes":minutes}),
            )?;
            self.minutes = minutes;
            self.config_error = false;
            self.complete(now(), true);
        }
        Ok(())
    }

    #[cfg(windows)]
    pub fn desktop(&mut self, mode: Mode, bucket: &str) {
        self.viewer = Viewer::Desktop(mode, bucket.to_owned());
    }

    // A desktop selection remains active while minimized, even with the
    // taskbar indicator turned off. A plain server alone needs no account access.
    pub fn browser(&mut self, mode: Mode, at: i64) {
        #[cfg(windows)]
        if matches!(self.viewer, Viewer::Desktop(..)) {
            return;
        }
        self.viewer = if matches!(mode, Mode::Codex | Mode::Agy) {
            Viewer::Browser(mode, at)
        } else {
            Viewer::Idle
        };
    }

    pub fn active(&self, at: i64) -> Option<Mode> {
        match self.viewer {
            #[cfg(windows)]
            Viewer::Desktop(mode, _) => Some(mode),
            Viewer::Browser(mode, last) if (0..45_000).contains(&(at - last)) => Some(mode),
            _ => None,
        }
    }

    pub fn agy_due(&self, at: i64, initial: bool) -> bool {
        self.due.is_some_and(|due| initial || at >= due)
    }

    pub fn ready(&mut self, at: i64, logs: &Value) -> bool {
        if self.due.is_none_or(|due| at < due) {
            return false;
        }
        let bucket = match &self.viewer {
            #[cfg(windows)]
            Viewer::Desktop(Mode::Codex, id) if !id.is_empty() => id.as_str(),
            #[cfg(windows)]
            Viewer::Desktop(Mode::Codex, _) => "codex",
            Viewer::Browser(Mode::Codex, last) if (0..45_000).contains(&(at - last)) => "codex",
            _ => return false,
        };
        if let Some(until) = quota::fresh_until(logs, bucket, at, self.minutes as i64 * MINUTE) {
            self.due = Some(until);
            return false;
        }
        true
    }

    // Manual success and scheduled success share one deadline. Never try
    // to catch up multiple missed ticks after the computer wakes from sleep.
    pub fn complete(&mut self, at: i64, success: bool) {
        self.failures = if success || self.minutes == 0 {
            0
        } else {
            (self.failures + 1).min(6)
        };
        let delay = (self.minutes as i64 * MINUTE * (1 << self.failures)).min(MAX_DELAY);
        self.due = (delay > 0).then_some(at + delay);
    }

    pub fn status(&self) -> Value {
        json!({"minutes":self.minutes,"nextAt":self.due,"failures":self.failures,
               "configError":self.config_error})
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn defaults_to_five_minutes_and_only_persists_known_intervals() {
        let dir = tempdir().unwrap();
        let path = dir.path();
        let t = now();
        let mut p = Schedule::load(path);
        assert_eq!(p.minutes, 5);
        assert!(p.due.unwrap() >= t + 5 * MINUTE);
        for n in [1, 3, 5, 10, 30, 0] {
            p.set(path, n).unwrap();
            let loaded = Schedule::load(path);
            assert_eq!(loaded.minutes, n);
            assert_eq!(loaded.due.is_none(), n == 0);
        }
        assert!(p.set(path, 2).is_err());
        assert_eq!(Schedule::load(path).minutes, 0);
        p.complete(t, true);
        assert!(p.due.is_none());
        fs::write(path.join(PREFERENCES), b"invalid").unwrap();
        let mut error = Schedule::load(path);
        assert!(error.config_error && error.due.is_none());
        error.set(path, 0).unwrap();
        assert!(!Schedule::load(path).config_error);
        assert!(error.set(&path.join("missing"), 3).is_err());
        assert_eq!(error.minutes, 0);
    }

    #[test]
    fn fresh_logs_defer_to_the_earlier_deadline_and_do_not_cross_buckets() {
        let at = now();
        let mut p = Schedule::new(5, at - 5 * MINUTE);
        let mut logs = json!({"buckets":[{"limitId":"codex","time":at-50,
            "primary":{"usedPercent":0,"minutes":10080},
            "secondary":{"usedPercent":100,"minutes":300,"observedAt":at-3*MINUTE}}]});
        p.browser(Mode::Codex, at);
        assert!(!p.ready(at, &logs));
        assert_eq!(p.due, Some(at + 2 * MINUTE));
        p.browser(Mode::Codex, at + 2 * MINUTE);
        assert!(p.ready(at + 2 * MINUTE, &logs));
        let expiry = at / 1000 + 40;
        logs["buckets"][0]["primary"]["resetAt"] = json!(expiry);
        assert_eq!(
            quota::fresh_until(&logs, "codex", at, 5 * MINUTE),
            Some(expiry * 1000)
        );
        assert_eq!(
            quota::fresh_until(&logs, "codex", expiry * 1000, 5 * MINUTE),
            None
        );
        assert_eq!(quota::fresh_until(&logs, "other", at, 5 * MINUTE), None);
        logs["buckets"][0]["secondary"] = Value::Null;
        assert!(quota::fresh_until(&logs, "codex", at, 5 * MINUTE).is_none());
        logs["buckets"][0]["primary"]["minutes"] = json!(300);
        assert!(quota::fresh_until(&logs, "codex", at, 5 * MINUTE).is_none());
    }

    #[test]
    fn failures_back_off_but_a_success_restarts_the_selected_interval() {
        let mut p = Schedule::new(5, now());
        let mut at = p.due.unwrap();
        for n in [10, 20, 40, 60, 60, 60, 60] {
            p.complete(at, false);
            assert_eq!(p.due, Some(at + n * MINUTE));
            at = p.due.unwrap();
        }
        p.complete(at, true);
        assert_eq!(p.failures, 0);
        assert_eq!(p.due, Some(at + 5 * MINUTE));
    }

    #[test]
    fn no_codex_requests_from_other_modes_and_no_catch_up_bursts() {
        let t = now();
        let mut p = Schedule::new(1, t);
        assert!(!p.ready(t + MINUTE, &Value::Null));
        p.browser(Mode::Codex, t);
        assert!(!p.ready(t + MINUTE, &Value::Null));
        p.browser(Mode::Pi, t + MINUTE);
        assert!(!p.ready(t + MINUTE, &Value::Null));
        p.browser(Mode::Agy, t + MINUTE);
        assert_eq!(p.active(t + MINUTE), Some(Mode::Agy));
        assert_eq!(p.active(t + 2 * MINUTE), None);
        assert!(!p.ready(t + MINUTE, &Value::Null));
        assert!(p.agy_due(t, true));
        assert!(!p.agy_due(t, false));
        assert!(!Schedule::new(0, t).agy_due(t, true));
        #[cfg(windows)]
        {
            p.desktop(Mode::Dsh, "");
            p.browser(Mode::Codex, t + MINUTE);
            assert!(!p.ready(t + MINUTE, &Value::Null));
            p.desktop(Mode::Codex, "codex");
        }
        let wake = t + 180 * MINUTE;
        p.browser(Mode::Codex, wake);
        assert!(p.ready(wake, &Value::Null));
        p.complete(wake, true);
        assert!(!p.ready(wake + 1000, &Value::Null));
    }
}
