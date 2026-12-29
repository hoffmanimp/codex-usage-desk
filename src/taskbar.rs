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
    sync::atomic::{AtomicBool, Ordering},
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
    types::{TreeScope, UIProperty},
};
use winsafe::{self as win, co};
use wry::{PageLoadEvent, WebView, WebViewBuilder, WebViewBuilderExtWindows, WebViewExtWindows};

// Geometry (UI Automation), stacking (Win32), and quota data each have their
// own cadence. Stacking must keep working when nothing else has changed.
const METER_TICK: Duration = Duration::from_millis(125);
const ORDER_CHECK: Duration = Duration::from_millis(32);
const STACK_INTERVAL: Duration = Duration::from_millis(500);
const PROBE_INTERVAL: Duration = Duration::from_secs(2);
const PROBE_RETRY: Duration = Duration::from_millis(200);
const MISS_GRACE: Duration = Duration::from_millis(800);
const PROBE_TIMEOUT: Duration = Duration::from_secs(5);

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
    Credits,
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

#[derive(Clone, Copy, PartialEq, Debug)]
struct Gap {
    // Identity and bounds of the specific shell we measured.
    tray: isize,
    bounds: [i32; 4],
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
fn taskbar() -> Option<win::HWND> {
    win::HWND::FindWindow(Some(win::AtomStr::from_str("Shell_TrayWnd")), None)
        .ok()
        .flatten()
}

fn bounds(r: win::RECT) -> [i32; 4] {
    [r.left, r.top, r.right, r.bottom]
}

// Ok(None) is a confirmed absence of space. A failed UIA read is not proof
// that the weather button disappeared (Explorer can rebuild the tree).
fn free_space(ui: &UIAutomation) -> Result<Option<Gap>> {
    // Searching the desktop also queries unrelated windows, including
    // WebView2 while it rebuilds its accessibility tree during a reload.
    let Some(tray) = taskbar() else {
        return Ok(None);
    };
    let rect = tray.GetWindowRect()?;
    let bar = ui.element_from_handle((tray.ptr() as isize).into())?;
    let lookup = |name: &str| -> Result<_> {
        let id = ui.create_property_condition(UIProperty::AutomationId, name.into(), None)?;
        let button = bar.find_first(TreeScope::Descendants, &id)?;
        Ok((button.get_bounding_rectangle()?, button.is_offscreen()?))
    };
    let (weather, weather_hidden) = lookup("WidgetsButton")?;
    let (start, start_hidden) = lookup("StartButton")?;
    let gap = Gap {
        tray: tray.ptr() as isize,
        bounds: bounds(rect),
        left: weather.get_right(),
        right: start.get_left(),
        top: weather.get_top().max(start.get_top()),
        bottom: weather.get_bottom().min(start.get_bottom()),
    };
    Ok(
        (!weather_hidden && !start_hidden && gap.right > gap.left && gap.bottom > gap.top)
            .then_some(gap),
    )
}

#[derive(Default)]
struct Measurements {
    valid: Option<(Instant, Gap)>,
    missed: Option<Instant>,
}
impl Measurements {
    fn record(&mut self, at: Instant, reading: Result<Option<Gap>>) -> Duration {
        match reading {
            Ok(gap) => {
                let changed = gap != self.valid.map(|(_, g)| g);
                self.valid = gap.map(|g| (at, g));
                self.missed = None;
                if changed {
                    return PROBE_RETRY;
                }
            }
            Err(_) => {
                let since = *self.missed.get_or_insert(at);
                if at.duration_since(since) < MISS_GRACE {
                    return PROBE_RETRY;
                }
                self.valid = None;
            }
        }
        PROBE_INTERVAL
    }

    fn placement(&self, at: Instant, scale: f64, existing: Option<Frame>) -> Option<(Gap, Frame)> {
        let (last, gap) = self.valid?;
        let frame = gap.place(scale, 256.)?;
        let expired = self
            .missed
            .is_some_and(|t| at.duration_since(t) >= MISS_GRACE);
        // A pending COM call is not a negative reading. Only keep the exact
        // visible frame, still gated by fresh native checks in exposure().
        // Never use stale geometry to move or re-open a hidden meter.
        let current = at.duration_since(last) < PROBE_TIMEOUT || existing == Some(frame);
        (!expired && current).then_some((gap, frame))
    }
}

#[derive(Clone, Copy, PartialEq, Debug)]
enum Exposure {
    Clear,
    Obscured,
    Gone,
}

impl Gap {
    // Always check the actual shell below the overlay before raising it. These
    // probes are in physical pixels in the margins left by Gap::place.
    fn exposure(self, f: Frame, meter: &win::HWND) -> Exposure {
        let Some(tray) = taskbar() else {
            return Exposure::Gone;
        };
        let right = f.x + f.w as i32;
        let bottom = f.y + f.h as i32;
        if tray.ptr() as isize != self.tray
            || !tray.IsWindowVisible()
            || !tray.GetWindowRect().is_ok_and(|r| {
                bounds(r) == self.bounds
                    && r.left <= f.x
                    && r.right >= right
                    && r.top <= f.y
                    && r.bottom >= bottom
            })
        {
            return Exposure::Gone;
        }
        let y = f.y + f.h as i32 / 2;
        let clear = [f.x - 2, (f.x + right) / 2, right + 2]
            .into_iter()
            .all(|x| {
                win::HWND::WindowFromPoint(win::POINT::with(x, y))
                    .and_then(|h| h.GetAncestor(co::GA::ROOT))
                    .is_some_and(|h| h.ptr() == tray.ptr() || h.ptr() == meter.ptr())
            });
        if clear {
            Exposure::Clear
        } else {
            Exposure::Obscured
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Placement {
    Idle,
    Place(Frame),
    Raise,
    Hide,
}

// Check the short run of windows just above the meter. Bound traversal
// during reordering and let the slow repair path handle a deeper stack.
fn covered_by(hwnd: &win::HWND, other: isize) -> bool {
    let mut next = hwnd.GetWindow(co::GW::HWNDPREV);
    for _ in 0..16 {
        let Ok(w) = next else { break };
        if w.ptr() as isize == other {
            return true;
        }
        next = w.GetWindow(co::GW::HWNDPREV);
    }
    false
}

#[derive(Default)]
struct Layer {
    frame: Option<Frame>,
    raised: Option<Instant>,
    blocked: Option<Instant>,
}
impl Layer {
    fn plan(&mut self, at: Instant, target: Option<(Frame, Exposure)>, refresh: bool) -> Placement {
        let hide = if self.frame.is_some() {
            Placement::Hide
        } else {
            Placement::Idle
        };
        match target {
            None | Some((_, Exposure::Gone)) => {
                self.blocked = None;
                hide
            }
            Some((f, Exposure::Obscured)) => {
                // Never raise over another surface. Give a transient shell
                // transition two ticks, but never keep an unsafe old frame.
                let since = *self.blocked.get_or_insert(at);
                if self.frame != Some(f) || at.duration_since(since) >= METER_TICK * 2 {
                    hide
                } else {
                    Placement::Idle
                }
            }
            Some((f, Exposure::Clear)) => {
                let recovered = self.blocked.take().is_some();
                if self.frame != Some(f) {
                    Placement::Place(f)
                } else if refresh
                    || recovered
                    || self
                        .raised
                        .is_none_or(|t| at.duration_since(t) >= STACK_INTERVAL)
                {
                    Placement::Raise
                } else {
                    Placement::Idle
                }
            }
        }
    }
    fn apply(&mut self, hwnd: &win::HWND, at: Instant, action: Placement) -> win::SysResult<()> {
        let flags = co::SWP::NOACTIVATE | co::SWP::NOOWNERZORDER;
        let fixed = flags | co::SWP::NOMOVE | co::SWP::NOSIZE;
        match action {
            Placement::Idle => return Ok(()),
            Placement::Hide => {
                hwnd.SetWindowPos(
                    win::HwndPlace::None,
                    win::POINT::default(),
                    win::SIZE::default(),
                    fixed | co::SWP::HIDEWINDOW | co::SWP::NOZORDER,
                )?;
                self.frame = None;
                self.raised = None;
                return Ok(());
            }
            Placement::Place(f) => {
                hwnd.SetWindowPos(
                    win::HwndPlace::Place(co::HWND_PLACE::TOPMOST),
                    win::POINT::with(f.x, f.y),
                    win::SIZE::with(f.w as i32, f.h as i32),
                    flags | co::SWP::SHOWWINDOW,
                )?;
                self.frame = Some(f);
            }
            Placement::Raise => {
                // Even unchanged bounds and WS_EX_TOPMOST do not guarantee
                // composition after a taskbar refresh or Show Desktop. Leave
                // WebView2's size, visibility and contents alone here.
                hwnd.SetWindowPos(
                    win::HwndPlace::Place(co::HWND_PLACE::TOPMOST),
                    win::POINT::default(),
                    win::SIZE::default(),
                    fixed,
                )?;
            }
        }
        self.raised = Some(at);
        Ok(())
    }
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
        let fit = if matches!(s.detail, Detail::Time | Detail::Rate) && at - seen < 900_000 {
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
        let mut body = meter_content(s, b, now(), &snap.forecast, &credits.forecast)?;
        if s.mode == Mode::Codex
            && s.detail == Detail::Credits
            && b["limitId"] == "codex"
            && !body["week"].is_null()
        {
            body["week"]["remainingCredits"] = json!(app.weekly.hint(&body["week"], now(), true));
        }
        body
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

fn window_handle(window: &Window) -> Result<win::HWND> {
    let mut found = None;
    win::EnumThreadWindows(win::GetCurrentThreadId(), |h| {
        if h.ptr() as isize == window.hwnd() {
            found = Some(h)
        }
        true
    })?;
    found.context("no taskbar window handle")
}

pub struct Meter {
    view: WebView,
    window: Window,
    native: win::HWND,
    source: Arc<App>,
    settings: Settings,
    geometry: Arc<Mutex<Measurements>>,
    probe: thread::Thread,
    foreground: Option<usize>,
    follow_up: Option<Instant>,
    next_check: Instant,
    layer: Layer,
    next_data: Instant,
    content: Option<Value>,
    repaint: Arc<AtomicBool>,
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
        let repaint = Arc::new(AtomicBool::new(false));
        let page = repaint.clone();
        let view = WebViewBuilder::new()
            .with_environment(parent.environment())
            .with_html(meter_html())
            .with_on_page_load_handler(move |event, _| {
                if matches!(event, PageLoadEvent::Finished) {
                    page.store(true, Ordering::Release);
                }
            })
            .with_transparent(true)
            .with_focused(false)
            .with_devtools(false)
            .with_default_context_menus(false)
            .with_browser_accelerator_keys(false)
            .build(&window)?;
        // Resolve the handle on this UI thread and keep it with its owning
        // window. ShowWindow(SW_SHOW) can activate even a no-activate window.
        let native = window_handle(&window)?;
        let geometry = Arc::new(Mutex::new(Measurements::default()));
        let handle = Arc::downgrade(&geometry);
        // UI Automation runs on a separate COM thread. A slow shell must not
        // freeze the panel. The weak reference ends the probe on hide or quit.
        let probe = thread::Builder::new()
            .name("taskbar-position".into())
            .spawn(move || {
                let mut ui = None;
                while handle.strong_count() > 0 {
                    if ui.is_none() {
                        ui = UIAutomation::new().ok();
                    }
                    let Some(ui) = ui.as_ref() else {
                        thread::park_timeout(PROBE_INTERVAL);
                        continue;
                    };
                    let found = free_space(ui);
                    let Some(g) = handle.upgrade() else { break };
                    let delay = g.lock().unwrap().record(Instant::now(), found);
                    drop(g);
                    thread::park_timeout(delay);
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
            follow_up: None,
            next_check: Instant::now(),
            layer: Layer::default(),
            next_data: Instant::now(),
            content: None,
            repaint,
        })
    }
    pub fn update(&mut self, source: Arc<App>, settings: Settings) {
        if self.settings != settings {
            self.settings = settings;
            self.source = source;
            self.next_data = Instant::now();
            self.next_check = self.next_data;
            self.tick(false);
        }
    }
    pub fn poll(&mut self) -> Instant {
        let at = Instant::now();
        let visible = self.layer.frame.is_some() && self.layer.blocked.is_none();
        let covered = visible
            && self
                .geometry
                .lock()
                .unwrap()
                .valid
                .is_some_and(|(_, g)| covered_by(&self.native, g.tray));
        if covered || at >= self.next_check {
            self.tick(covered);
        }
        if self.layer.frame.is_some() && self.layer.blocked.is_none() {
            self.next_check.min(Instant::now() + ORDER_CHECK)
        } else {
            self.next_check
        }
    }
    fn tick(&mut self, covered: bool) {
        let at = Instant::now();
        self.next_check = at + METER_TICK;
        let front = win::HWND::GetForegroundWindow().map(|w| w.ptr() as usize);
        let switched = front != self.foreground;
        let confirm = self.follow_up.is_some_and(|due| at >= due);
        if switched || confirm {
            self.foreground = front;
            // Measure once now and again after the shell's layout animation.
            // A second switch never postpones the first repair.
            self.follow_up = switched.then_some(at + METER_TICK * 2);
            self.probe.unpark();
        }

        if self.layer.frame.is_some() && !self.native.IsWindowVisible() {
            self.layer = Layer::default();
        }
        let placement = self.geometry.lock().unwrap().placement(
            at,
            self.window.scale_factor(),
            self.layer.frame,
        );
        if at >= self.next_data {
            if placement.is_some() {
                self.source.visible.store(now(), Ordering::Relaxed);
            }
            let current = values(&self.source, &self.settings);
            if self.content != current {
                self.content = current;
                self.repaint.store(true, Ordering::Release);
            }
            self.next_data =
                at + Duration::from_millis(if self.content.is_some() { 1500 } else { 500 });
        }

        let target = placement.and_then(|(g, f)| {
            self.content.as_ref()?;
            Some((f, g.exposure(f, &self.native)))
        });
        let action = self.layer.plan(at, target, covered || switched || confirm);
        if self.layer.apply(&self.native, at, action).is_err() {
            return;
        }
        if self.layer.frame.is_some()
            && let Some(v) = &self.content
            && self.repaint.swap(false, Ordering::AcqRel)
            && self
                .view
                .evaluate_script(&format!("window.paintLimits?.({v})"))
                .is_err()
        {
            self.repaint.store(true, Ordering::Release);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_gap() -> Gap {
        Gap {
            tray: 1,
            bounds: [0, 896, 1600, 944],
            left: 128,
            right: 500,
            top: 896,
            bottom: 944,
        }
    }

    #[test]
    fn missed_measurements_retry_briefly_but_expired_or_invalid_space_hides() {
        let t = Instant::now();
        let mut state = Measurements::default();
        let g = test_gap();
        state.record(t, Ok(Some(g)));
        let miss = t + PROBE_INTERVAL;
        assert_eq!(
            state.record(miss, Err(anyhow::anyhow!("busy"))),
            PROBE_RETRY
        );
        let f = g.place(1., 256.).unwrap();
        assert_eq!(
            state.placement(miss + PROBE_RETRY, 1., Some(f)),
            Some((g, f))
        );
        state.record(miss + PROBE_RETRY, Err(anyhow::anyhow!("busy")));
        assert_eq!(state.placement(miss + MISS_GRACE, 1., Some(f)), None);
        let next = miss + MISS_GRACE;
        state.record(next, Ok(Some(g)));
        assert_eq!(state.placement(next + PROBE_TIMEOUT, 1., None), None);
        state.record(next + PROBE_TIMEOUT, Ok(None));
        assert_eq!(state.placement(next + PROBE_TIMEOUT, 1., Some(f)), None);
    }

    #[test]
    fn stalled_shell_measurement_can_only_keep_an_existing_unchanged_frame() {
        let mut state = Measurements::default();
        let g = test_gap();
        let f = g.place(1., 256.).unwrap();
        let t = Instant::now();
        state.record(t, Ok(Some(g)));
        let wait = t + Duration::from_secs(60);
        assert_eq!(state.placement(wait, 1., Some(f)), Some((g, f)));
        assert_eq!(state.placement(wait, 1., None), None);
        assert_eq!(state.placement(wait, 1.25, Some(f)), None);
        state.record(wait, Ok(None));
        assert_eq!(state.placement(wait, 1., Some(f)), None);
    }

    #[test]
    fn switching_and_periodic_repairs_only_restore_stacking() {
        let at = Instant::now();
        let f = test_gap().place(1., 256.).unwrap();
        let mut layer = Layer {
            frame: Some(f),
            raised: Some(at),
            blocked: None,
        };
        let available = Some((f, Exposure::Clear));
        assert_eq!(
            layer.plan(at + METER_TICK, available, false),
            Placement::Idle
        );
        assert_eq!(
            layer.plan(at + METER_TICK, available, true),
            Placement::Raise
        );
        assert_eq!(
            layer.plan(at + STACK_INTERVAL, available, false),
            Placement::Raise
        );
        let moved = Frame { x: f.x + 40, ..f };
        assert_eq!(
            layer.plan(at, Some((moved, Exposure::Clear)), false),
            Placement::Place(moved)
        );
        assert_eq!(layer.plan(at, None, true), Placement::Hide);
        assert_eq!(
            layer.plan(at, Some((f, Exposure::Gone)), true),
            Placement::Hide
        );
        assert_eq!(Layer::default().plan(at, None, true), Placement::Idle);
    }

    #[test]
    fn never_raise_over_foreign_surfaces_and_keep_the_first_miss_deadline() {
        let t = Instant::now();
        let f = test_gap().place(1., 256.).unwrap();
        let mut layer = Layer {
            frame: Some(f),
            raised: Some(t),
            blocked: None,
        };
        let blocked = Some((f, Exposure::Obscured));
        assert_eq!(layer.plan(t, blocked, true), Placement::Idle);
        assert_eq!(
            layer.plan(t + METER_TICK, Some((f, Exposure::Clear)), false),
            Placement::Raise
        );
        let later = t + STACK_INTERVAL;
        assert_eq!(layer.plan(later, blocked, true), Placement::Idle);
        assert_eq!(
            layer.plan(later + METER_TICK, blocked, true),
            Placement::Idle
        );
        assert_eq!(
            layer.plan(later + METER_TICK * 2, blocked, true),
            Placement::Hide
        );
        assert_eq!(
            layer.plan(later + METER_TICK * 3, Some((f, Exposure::Clear)), false),
            Placement::Raise
        );
    }

    #[test]
    #[ignore = "requires an interactive Windows desktop"]
    fn native_reordering_recovers_without_resizing_or_activating() {
        use tao::{event_loop::EventLoopBuilder, platform::windows::EventLoopBuilderExtWindows};
        let events = EventLoopBuilder::new().with_any_thread(true).build();
        let make = || {
            WindowBuilder::new()
                .with_visible(false)
                .with_focusable(false)
                .with_focused(false)
                .with_resizable(false)
                .with_decorations(false)
                .with_skip_taskbar(true)
                .with_always_on_top(true)
                .build(&events)
                .unwrap()
        };
        let (meter, other) = (make(), make());
        let (hwnd, cover) = (
            window_handle(&meter).unwrap(),
            window_handle(&other).unwrap(),
        );
        let first = || {
            let mut result = None;
            let _ = win::EnumWindows(|h| {
                if h.ptr() == hwnd.ptr() || h.ptr() == cover.ptr() {
                    result = Some(h.ptr() == hwnd.ptr());
                    return false;
                }
                true
            });
            result.unwrap()
        };
        let mut layer = Layer::default();
        let mut blocker = Layer::default();
        let f = Frame {
            x: -30000,
            y: -30000,
            w: 160,
            h: 40,
        };
        let t = Instant::now();
        layer.apply(&hwnd, t, Placement::Place(f)).unwrap();
        let rect = hwnd.GetWindowRect().unwrap();
        for i in 1..=25 {
            let now = t + ORDER_CHECK * i;
            blocker.apply(&cover, now, Placement::Place(f)).unwrap();
            assert!(!first());
            let covered = covered_by(&hwnd, cover.ptr() as isize);
            assert!(covered);
            let action = layer.plan(now, Some((f, Exposure::Clear)), covered);
            assert_eq!(action, Placement::Raise);
            layer.apply(&hwnd, now, action).unwrap();
            assert!(first());
            assert!(!covered_by(&hwnd, cover.ptr() as isize));
            assert!(hwnd.GetWindowRect().unwrap() == rect);
            assert!(hwnd.IsWindowVisible());
            assert!(
                win::HWND::GetForegroundWindow()
                    .is_none_or(|w| w.ptr() != hwnd.ptr() && w.ptr() != cover.ptr())
            );
        }
        layer.apply(&hwnd, Instant::now(), Placement::Hide).unwrap();
        assert!(!hwnd.IsWindowVisible());
    }

    #[test]
    fn weather_gap_respects_dpi_and_never_covers_the_start_button() {
        let gap = Gap {
            tray: 1,
            bounds: [0, 1516, 2560, 1600],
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
