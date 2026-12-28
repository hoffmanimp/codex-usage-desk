//! A separate non-activating WebView. Observe the free space beside the Windows
//! weather button, without modifying Explorer or attaching to a system window.
use crate::{
    App,
    agents::Mode,
    forecast::{self, Series},
    model::{now, text, valid_id},
    quota,
};
use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    sync::atomic::Ordering,
    sync::{Arc, Mutex},
    thread,
    time::{Duration, Instant},
};
use tao::{
    dpi::PhysicalSize,
    event_loop::EventLoopWindowTarget,
    platform::windows::{WindowBuilderExtWindows, WindowExtWindows},
    window::{Window, WindowBuilder},
};
use uiautomation::{
    core::UIAutomation,
    types::{Point, TreeScope, UIProperty},
};
use winsafe::{self as win, co};
use wry::{WebView, WebViewBuilder, WebViewBuilderExtWindows, WebViewExtWindows};

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Scope {
    #[default]
    All,
    Week,
    Short,
}
#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Detail {
    #[default]
    Time,
    Rate,
    Balance,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Settings {
    pub enabled: bool,
    pub mode: Mode,
    pub english: bool,
    pub bucket: String,
    #[serde(default)]
    scope: Scope,
    #[serde(default)]
    detail: Detail,
    #[serde(default)]
    week_range: Option<i64>,
    #[serde(default)]
    short_range: Option<i64>,
}
impl Settings {
    pub fn from_message(s: &str) -> Option<Self> {
        if s.len() > 384 {
            return None;
        }
        let settings: Self = serde_json::from_str(s).ok()?;
        ((settings.bucket.is_empty() || valid_id(&settings.bucket, 120))
            && settings
                .week_range
                .is_none_or(|n| forecast::WEEK.contains(&n))
            && settings
                .short_range
                .is_none_or(|n| forecast::SHORT.contains(&n)))
        .then_some(settings)
    }
}

#[derive(Clone, Copy)]
struct Gap {
    tray_above: bool,
    left: i32,
    right: i32,
    top: i32,
    bottom: i32,
}
#[derive(Clone, Copy, PartialEq, Debug)]
struct Frame {
    x: i32,
    y: i32,
    w: u32,
    h: u32,
}
impl Gap {
    fn place(self, scale: f64, width_dp: f64) -> Option<Frame> {
        let px = |n: f64| (n * scale).round() as i32;
        let width = px(width_dp).min(self.right - self.left - px(12.));
        let height = (self.bottom - self.top - px(4.)).min(px(40.));
        if width < px(90.) || height < px(32.) {
            return None;
        }
        Some(Frame {
            x: self.left + px(6.),
            y: self.top + (self.bottom - self.top - height) / 2,
            w: width as u32,
            h: height as u32,
        })
    }
}
fn free_space(ui: &UIAutomation) -> Option<Gap> {
    let class = ui
        .create_property_condition(UIProperty::ClassName, "Shell_TrayWnd".into(), None)
        .ok()?;
    let desktop = ui.get_root_element().ok()?;
    let bar = desktop.find_first(TreeScope::Children, &class).ok()?;
    let lookup = |name: &str| {
        let id = ui
            .create_property_condition(UIProperty::AutomationId, name.into(), None)
            .ok()?;
        let button = bar.find_first(TreeScope::Descendants, &id).ok()?;
        if button.is_offscreen().ok()? {
            return None;
        }
        button.get_bounding_rectangle().ok()
    };
    let weather = lookup("WidgetsButton")?;
    let start = lookup("StartButton")?;
    let left = weather.get_right();
    let right = start.get_left();
    let top = weather.get_top().max(start.get_top());
    let bottom = weather.get_bottom().min(start.get_bottom());
    if right <= left || bottom <= top {
        return None;
    }
    // This sample point stays outside the meter even when it is already visible.
    let hit = ui
        .element_from_point(Point::new(left + 2, (top + bottom) / 2))
        .ok()?;
    if hit.get_process_id().ok()? != bar.get_process_id().ok()? {
        return None;
    }
    // Explorer can raise the taskbar without changing its geometry. Check
    // which of the two windows comes first in the desktop's stacking order.
    let meter = ui
        .create_property_condition(UIProperty::ClassName, "UsageDeskQuotaMeter".into(), None)
        .ok()?;
    let owner = ui
        .create_property_condition(
            UIProperty::ProcessId,
            (std::process::id() as i32).into(),
            None,
        )
        .ok()?;
    let pair = ui
        .create_or_condition(class, ui.create_and_condition(meter, owner).ok()?)
        .ok()?;
    let front = desktop.find_first(TreeScope::Children, &pair).ok()?;
    Some(Gap {
        tray_above: front.get_process_id().ok()? == bar.get_process_id().ok()?,
        left,
        right,
        top,
        bottom,
    })
}

fn active_window(bucket: &Value, minutes: i64, at: i64) -> Option<&Value> {
    let w = ["primary", "secondary"]
        .iter()
        .map(|&k| &bucket[k])
        .find(|v| v["minutes"].as_f64() == Some(minutes as f64))?;
    let seen = w["observedAt"]
        .as_i64()
        .or_else(|| bucket["time"].as_i64())?;
    let used = w["usedPercent"].as_f64()?;
    if !(0.0..=100.0).contains(&used)
        || seen <= 0
        || seen > at
        || at - seen >= minutes * 60_000
        || w["resetAt"]
            .as_f64()
            .is_some_and(|s| s * 1000. <= at as f64)
    {
        return None;
    }
    Some(w)
}
// Follow the Windows shell theme independently of the dashboard's theme.
fn shell_light() -> Option<bool> {
    match win::HKEY::CURRENT_USER
        .RegGetValue(
            Some(r"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize"),
            Some("SystemUsesLightTheme"),
            co::RRF::RT_REG_DWORD,
        )
        .ok()?
    {
        win::RegistryValue::Dword(v) => Some(v != 0),
        _ => None,
    }
}

fn meter_content(
    s: &Settings,
    b: &Value,
    at: i64,
    logs: &Series,
    account: &Series,
) -> Option<Value> {
    let reading = |minutes, range| {
        let w = active_window(b, minutes, at)?;
        let seen = w["observedAt"].as_i64().or_else(|| b["time"].as_i64())?;
        let fit = if s.detail != Detail::Balance && at - seen < 900_000 {
            logs.estimates(b, w, account, at, Some(range))
        } else {
            None
        };
        Some(
            json!({"minutes":minutes,"usedPercent":w["usedPercent"],"resetAt":w["resetAt"],
            "at":seen, "carried":!w["observedAt"].is_null(),"fit":fit}),
        )
    };
    let week = if s.scope == Scope::Short {
        None
    } else {
        reading(10080, s.week_range.unwrap_or(60))
    };
    let short = if s.scope == Scope::Week {
        None
    } else {
        reading(300, s.short_range.unwrap_or(120))
    };
    if week.is_none() && short.is_none() {
        return None;
    }
    Some(
        json!({"name":s.mode.label(),"group":(s.mode==Mode::Agy).then_some(&b["limitName"]),"english":s.english,"detail":s.detail,
        "week":week,"short":short,"minute":at/60_000}),
    )
}

fn values(app: &App, s: &Settings) -> Option<Value> {
    let snap = app.view();
    let mut content = {
        let credits = app.credits.lock().unwrap();
        let q = quota::display(&snap.quota, &credits.windows);
        let buckets = q["buckets"].as_array()?;
        let target = if s.bucket.is_empty() && s.mode == Mode::Agy {
            "agy.gemini"
        } else if s.bucket.is_empty() {
            s.mode.name()
        } else {
            &s.bucket
        };
        let b = buckets
            .iter()
            .find(|v| text(&v["limitId"]) == target)
            .or_else(|| buckets.first().filter(|_| s.bucket.is_empty()))?;
        meter_content(s, b, now(), &snap.forecast, &credits.forecast)?
    };
    content["light"] = json!(shell_light());
    Some(content)
}

fn meter_html() -> String {
    include_str!("../public/taskbar.html")
        .replace("/*METER_CSS*/", include_str!("../public/meter.css"))
        .replace("/*PROJECTION*/", include_str!("../public/projection.js"))
        .replace("/*METER_JS*/", include_str!("../public/meter.js"))
}

pub struct Meter {
    view: WebView,
    window: Window,
    native: win::HWND,
    source: Arc<App>,
    settings: Settings,
    geometry: Arc<Mutex<Option<(Instant, Gap)>>>,
    probe: thread::Thread,
    foreground: Option<usize>,
    frame: Option<Frame>,
    next: Instant,
    rendered: Option<Value>,
}
impl Meter {
    pub fn create<T>(
        target: &EventLoopWindowTarget<T>,
        parent: &WebView,
        source: Arc<App>,
        settings: Settings,
    ) -> Result<Self> {
        let window = WindowBuilder::new()
            .with_title("Usage Desk · Limits")
            .with_window_classname("UsageDeskQuotaMeter")
            .with_visible(false)
            .with_focusable(false)
            .with_focused(false)
            .with_resizable(false)
            .with_undecorated_shadow(false)
            .with_minimizable(false)
            .with_maximizable(false)
            .with_closable(false)
            .with_decorations(false)
            .with_skip_taskbar(true)
            .with_always_on_top(true)
            .with_transparent(true)
            .with_inner_size(PhysicalSize::new(1, 1))
            .build(target)?;
        window.set_ignore_cursor_events(true)?;
        let view = WebViewBuilder::new()
            .with_environment(parent.environment())
            .with_html(meter_html())
            .with_transparent(true)
            .with_focused(false)
            .with_devtools(false)
            .with_default_context_menus(false)
            .with_browser_accelerator_keys(false)
            .build(&window)?;
        // Resolve the handle on this UI thread and keep it with its owning
        // window. ShowWindow(SW_SHOW) can activate even a no-activate window.
        let mut native = None;
        win::EnumThreadWindows(win::GetCurrentThreadId(), |h| {
            if h.ptr() as isize == window.hwnd() {
                native = Some(h)
            }
            true
        })?;
        let native = native.context("no taskbar window handle")?;
        let geometry = Arc::new(Mutex::new(None));
        let handle = Arc::downgrade(&geometry);
        // UI Automation runs on a separate COM thread. A slow shell must not
        // freeze the panel. The weak reference ends the probe on hide or quit.
        let probe = thread::Builder::new()
            .name("taskbar-position".into())
            .spawn(move || {
                let Ok(ui) = UIAutomation::new() else { return };
                while handle.strong_count() > 0 {
                    let found = free_space(&ui);
                    if let Some(g) = handle.upgrade() {
                        *g.lock().unwrap() = found.map(|gap| (Instant::now(), gap))
                    }
                    thread::park_timeout(Duration::from_secs(2));
                }
            })?;
        Ok(Self {
            view,
            native,
            window,
            source,
            settings,
            geometry,
            probe: probe.thread().clone(),
            foreground: None,
            frame: None,
            next: Instant::now(),
            rendered: None,
        })
    }
    pub fn update(&mut self, source: Arc<App>, settings: Settings) {
        if self.settings != settings {
            self.settings = settings;
            self.source = source;
            self.next = Instant::now();
            self.tick();
        }
    }
    pub fn tick(&mut self) {
        // Switching apps can change both the Start button position and the
        // stacking order. Request a fresh measurement, without taking focus.
        let front = win::HWND::GetForegroundWindow().map(|w| w.ptr() as usize);
        if front != self.foreground {
            self.foreground = front;
            self.probe.unpark();
            if self.frame.is_some() {
                self.next = Instant::now() + Duration::from_millis(180);
            }
        }
        if Instant::now() < self.next {
            return;
        }
        self.next =
            Instant::now() + Duration::from_millis(if self.frame.is_none() { 500 } else { 1500 });
        let gap = self
            .geometry
            .lock()
            .unwrap()
            .filter(|(t, _)| t.elapsed() < Duration::from_secs(6));
        let slot = gap.and_then(|(_, g)| {
            // Continue checking for the first observation while minimized.
            self.source.visible.store(now(), Ordering::Relaxed);
            let content = values(&self.source, &self.settings)?;
            Some((
                g.place(self.window.scale_factor(), 256.)?,
                g.tray_above,
                content,
            ))
        });
        let frame = slot.as_ref().map(|s| s.0);
        if let Some((f, covered, v)) = slot {
            if self.rendered.as_ref() != Some(&v) || self.frame != frame {
                let sent = self
                    .view
                    .evaluate_script(&format!("window.paintLimits?.({v})"))
                    .is_ok();
                self.rendered = (sent && self.frame.is_some()).then_some(v);
            }
            if (self.frame != frame || covered)
                && self
                    .native
                    .SetWindowPos(
                        win::HwndPlace::Place(co::HWND_PLACE::TOPMOST),
                        win::POINT::with(f.x, f.y),
                        win::SIZE::with(f.w as i32, f.h as i32),
                        co::SWP::SHOWWINDOW | co::SWP::NOACTIVATE | co::SWP::NOOWNERZORDER,
                    )
                    .is_err()
            {
                return;
            }
        } else if self.frame.is_some() {
            if self
                .native
                .SetWindowPos(
                    win::HwndPlace::None,
                    win::POINT::default(),
                    win::SIZE::default(),
                    co::SWP::HIDEWINDOW
                        | co::SWP::NOACTIVATE
                        | co::SWP::NOMOVE
                        | co::SWP::NOSIZE
                        | co::SWP::NOZORDER,
                )
                .is_err()
            {
                return;
            }
            self.rendered = None;
            let _ = self.view.evaluate_script("window.paintLimits?.(null)");
        }
        self.frame = frame;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn weather_gap_respects_dpi_and_never_covers_the_start_button() {
        let gap = Gap {
            tray_above: false,
            left: 277,
            right: 737,
            top: 1516,
            bottom: 1600,
        };
        let f = gap.place(1.75, 157.).unwrap();
        assert!(f.x > 277 && f.x + (f.w as i32) < 737 && f.y >= 1516 && f.y + (f.h as i32) <= 1600);
        assert!(Gap { right: 400, ..gap }.place(1.75, 157.).is_none());
        let compact = Gap {
            left: 158,
            right: 399,
            top: 900,
            bottom: 948,
            ..gap
        };
        let f = compact.place(1., 256.).unwrap();
        assert_eq!((f.x, f.y, f.w, f.h), (164, 904, 229, 40));
        assert!(
            Gap {
                right: 249,
                ..compact
            }
            .place(1., 256.)
            .is_none()
        );
    }
    #[test]
    fn separate_durations_remain_unknown_when_missing_or_expired() {
        let q = json!({"time":5000,"primary":{"minutes":10080,"usedPercent":33,"resetAt":50},
            "secondary":{"minutes":300,"usedPercent":100,"resetAt":7}});
        let logs = Series::default();
        let mut s = Settings::from_message(
            r#"{"enabled":true,"mode":"codex","english":false,"bucket":"codex"}"#,
        )
        .unwrap();
        let content = |s: &Settings, b: &Value, t| meter_content(s, b, t, &logs, &logs);
        let duo = content(&s, &q, 6000).unwrap();
        assert_eq!(duo["week"]["usedPercent"], 33);
        assert_eq!(duo["short"]["usedPercent"], 100);
        assert!(content(&s, &q, 7000).unwrap()["short"].is_null());
        assert!(content(&s, &q, 50000).is_none());
        s.scope = Scope::Short;
        assert!(content(&s, &q, 7000).is_none());
        assert!(content(&s, &q, 6000).unwrap()["week"].is_null());
        s.mode = Mode::Dsh;
        let short = json!({"time":5000,"primary":{"minutes":300,"usedPercent":0}});
        let item = content(&s, &short, 6000).unwrap();
        assert!(item["week"].is_null());
        assert_eq!(item["short"]["usedPercent"], 0);
        assert_eq!(item["name"], "DeepSeek Harness");
        assert!(content(&s, &short, 4999).is_none());
    }
    #[test]
    fn selected_fit_is_the_same_as_the_overview_and_keeps_updating_while_minimized() {
        let mut cfg = json!({"enabled":true,"mode":"codex","english":false,"bucket":"codex",
            "detail":"time","scope":"all","weekRange":15,"shortRange":60});
        let s = Settings::from_message(&cfg.to_string()).unwrap();
        for (key, invalid) in [
            ("shortRange", json!(720)),
            ("weekRange", json!(11)),
            ("scope", json!("other")),
            ("detail", json!("invalid")),
        ] {
            let mut bad = cfg.clone();
            bad[key] = invalid;
            assert!(Settings::from_message(&bad.to_string()).is_none());
        }
        let mut logs = Series::default();
        let mut account = Series::default();
        let mut b = Value::Null;
        for i in 0..=12 {
            let t = 60_000 * (i * 5 + 1);
            b = json!({"time":t,"limitId":"codex",
              "primary":{"minutes":300,"usedPercent":i,"resetAt":7200},
              "secondary":{"minutes":10080,"usedPercent":if i>9 {i*2-9}else{i},"resetAt":86400}});
            if i % 2 == 0 {
                logs.add(&b, t);
            } else {
                account.add(&b, t);
            }
        }
        let at = 3_660_000;
        let mut status = json!({"buckets":[b]});
        logs.attach(&mut status, &account, at);
        let body = meter_content(&s, &b, at, &logs, &account).unwrap();
        assert_eq!(
            body["week"]["fit"],
            status["buckets"][0]["secondary"]["forecasts"][0]
        );
        assert_eq!(
            body["short"]["fit"],
            status["buckets"][0]["primary"]["forecasts"][2]
        );
        assert_eq!(body["week"]["fit"]["perHour"], 24.);
        assert_eq!(body["short"]["fit"]["perHour"], 12.);
        assert!(
            meter_content(&s, &b, at + 900_000, &logs, &account).unwrap()["week"]["fit"].is_null()
        );
        cfg["scope"] = json!("week");
        cfg["detail"] = json!("balance");
        let s = Settings::from_message(&cfg.to_string()).unwrap();
        let body = meter_content(&s, &b, at, &logs, &account).unwrap();
        assert!(body["week"]["fit"].is_null() && body["short"].is_null());
    }
}
