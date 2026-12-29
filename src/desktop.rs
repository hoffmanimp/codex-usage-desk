//! Windows host for the same loopback dashboard used by --server.
use crate::{
    App, Config, VERSION,
    model::read_json,
    taskbar::{Meter, Settings},
};
use anyhow::{Context, Result, bail};
use serde_json::Value;
use std::{
    env, fs,
    path::PathBuf,
    sync::{Arc, atomic::Ordering},
    time::{Duration, Instant},
};
use tao::{
    dpi::{LogicalPosition, LogicalSize},
    event::{Event, WindowEvent},
    event_loop::{ControlFlow, EventLoopBuilder},
    platform::{
        run_return::EventLoopExtRunReturn,
        windows::{EventLoopBuilderExtWindows, IconExtWindows, WindowBuilderExtWindows},
    },
    window::{Icon, Theme, WindowBuilder},
};
use uuid::Uuid;
use wry::{NewWindowResponse, WebContext, WebViewBuilder, WebViewBuilderExtWindows};

const TICK: Duration = Duration::from_millis(300);

pub fn show_error(reason: &str) {
    rfd::MessageDialog::new()
        .set_title("Codex Usage Desk")
        .set_level(rfd::MessageLevel::Error)
        .set_description(reason)
        .show();
}

// One state lock covers both launch modes. Wait briefly for a simultaneous
// first launch to write its record, and never signal a different installation.
pub async fn activate(cfg: &Config) -> Result<()> {
    let exe = env::current_exe()?;
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(1))
        .build()?;
    let url = format!("http://127.0.0.1:{}/api/health", cfg.port);
    let deadline = Instant::now() + Duration::from_secs(5);
    while Instant::now() < deadline {
        if let Ok(record) = read_json(&cfg.state.join("server.json"))
            && record["port"] == cfg.port
            && record["version"] == VERSION
            && record["executable"]
                .as_str()
                .is_some_and(|p| exe == std::path::Path::new(p))
            && let Some(id) = record["instanceId"].as_str()
            && Uuid::try_parse(id).is_ok()
            && let Ok(response) = client.get(&url).send().await
            && let Ok(body) = response.bytes().await
            && let Ok(health) = serde_json::from_slice::<Value>(&body)
            && health["app"] == "codex-usage-desk"
            && health["instanceId"] == id
            && health["pid"] == record["pid"]
        {
            fs::write(cfg.state.join(format!("show-{id}")), "")?;
            return Ok(());
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    bail!(
        "The dashboard is already using this data folder. Stop the previous version with stop.cmd and try again."
    )
}

// The background follower stays headless until the first explicit launch.
// A document reload, theme switch or minimization never ends this future.
pub async fn session(app: Arc<App>, show: bool) {
    let signal = app.cfg.state.join(format!("show-{}", app.instance));
    if !show {
        while !signal.exists() {
            tokio::time::sleep(TICK).await;
        }
        let _ = fs::remove_file(&signal);
    }
    let result = tokio::task::spawn_blocking(move || run_window(app, signal)).await;
    match result {
        Ok(Ok(())) => {}
        Ok(Err(e)) => show_error(&format!("{e:#}")),
        Err(_) => show_error("The dashboard window stopped unexpectedly."),
    }
}

enum WindowAction {
    Theme(Theme),
    Meter(Settings),
    Close,
}

fn dashboard_url(base: &str, url: &str) -> bool {
    url == base || url.strip_prefix(base).is_some_and(|s| s.starts_with('#'))
}

fn run_window(app: Arc<App>, signal: PathBuf) -> Result<()> {
    let mut events = EventLoopBuilder::<WindowAction>::with_user_event()
        .with_any_thread(true)
        .build();
    let icon = Icon::from_resource(1, None).ok();
    let mut builder = WindowBuilder::new()
        .with_title("Codex Usage Desk")
        .with_window_classname("CodexUsageDeskWindow")
        .with_window_icon(icon.clone())
        .with_taskbar_icon(icon)
        .with_visible(false)
        .with_theme(Some(Theme::Dark));
    if let Some(screen) = events.primary_monitor() {
        let size = screen.size().to_logical::<f64>(screen.scale_factor());
        let w = (size.width - 80.).clamp(640., 1480.);
        let h = (size.height - 148.).clamp(440., 980.);
        builder = builder
            .with_inner_size(LogicalSize::new(w, h))
            .with_min_inner_size(LogicalSize::new(w.min(940.), h.min(590.)))
            .with_position(LogicalPosition::new(
                ((size.width - w) / 2.).max(0.),
                ((size.height - h - 88.) / 2.).max(0.),
            ))
            .with_maximized(w < 1150. || h < 700.);
    }
    let window = builder.build(&events)?;
    let proxy = events.create_proxy();
    let base = format!("http://127.0.0.1:{}/", app.cfg.port);
    let navigation = base.clone();
    let mut profile = WebContext::new(Some(app.cfg.state.join("webview2")));
    let webview = WebViewBuilder::new_with_web_context(&mut profile)
        .with_url(&base)
        .with_background_color((22, 23, 25, 255))
        .with_general_autofill_enabled(false)
        .with_scroll_bar_style(wry::ScrollBarStyle::FluentOverlay)
        .with_browser_accelerator_keys(false)
        .with_default_context_menus(false)
        .with_devtools(false)
        .with_navigation_handler(move |url| dashboard_url(&navigation, &url))
        .with_new_window_req_handler(move |url, _| {
            if matches!(url.as_str(),
                "https://developers.openai.com/api/docs/pricing" |
                "https://github.com/hoffmanimp/codex-usage-desk/releases/latest" |
                "https://developers.openai.com/api/docs/deprecations")
                || matches!(url.strip_prefix(&base), Some("readme" | "readme.zh"))
            {
                let _ = open::that_detached(url);
            }
            NewWindowResponse::Deny
        })
        .with_initialization_script(r#"
            document.addEventListener('DOMContentLoaded', () => {
                const root = document.documentElement;
                const sync = () => window.ipc.postMessage(root.dataset.theme);
                new MutationObserver(sync).observe(root, { attributes: true, attributeFilter: ['data-theme'] });
                sync();
                document.addEventListener('keydown', e => {
                    if (!e.isTrusted || e.altKey || e.shiftKey) return;
                    if (e.ctrlKey && e.code === 'KeyW') {
                        e.preventDefault();
                        window.ipc.postMessage('close');
                    } else if (e.key === 'F5' || (e.ctrlKey && e.code === 'KeyR')) {
                        e.preventDefault();
                        location.reload();
                    }
                });
            });
        "#)
        .with_ipc_handler(move |request| {
            let action = match request.body().as_str() {
                "dark" => WindowAction::Theme(Theme::Dark),
                "light" => WindowAction::Theme(Theme::Light),
                "close" => WindowAction::Close,
                other => match Settings::from_message(other) {
                    Some(s)=>WindowAction::Meter(s),
                    None=>return,
                },
            };
            let _ = proxy.send_event(action);
        })
        .build(&window)
        .context("Could not open the dashboard. Install Microsoft Edge WebView2 Runtime, or run start.cmd --browser.")?;
    window.set_visible(true);
    let _ = webview.focus();
    let mut next = Instant::now();
    let mut meter: Option<Meter> = None;
    let mut next_meter = next;
    events.run_return(|event, target, flow| {
        match event {
            Event::WindowEvent {
                window_id,
                event: WindowEvent::CloseRequested | WindowEvent::Destroyed,
                ..
            } if window_id == window.id() => {
                *flow = ControlFlow::Exit;
                return;
            }
            Event::UserEvent(WindowAction::Close) => {
                *flow = ControlFlow::Exit;
                return;
            }
            Event::UserEvent(WindowAction::Meter(settings)) => {
                next_meter = Instant::now();
                app.credits
                    .lock()
                    .unwrap()
                    .refresh
                    .desktop(settings.mode, &settings.bucket);
                if !settings.enabled {
                    meter = None;
                } else if let Ok(source) = app.sources.get(&app, settings.mode) {
                    if let Some(m) = &mut meter {
                        m.update(source, settings)
                    } else {
                        meter = Meter::create(target, &webview, source, settings)
                            .inspect_err(|e| eprintln!("Taskbar meter unavailable: {e}"))
                            .ok();
                    }
                } else {
                    meter = None;
                }
            }
            Event::UserEvent(WindowAction::Theme(theme)) => window.set_theme(Some(theme)),
            _ => {}
        }
        if Instant::now() >= next {
            if app.closing.load(Ordering::Relaxed) {
                *flow = ControlFlow::Exit;
                return;
            }
            if signal.exists() && fs::remove_file(&signal).is_ok() {
                if window.is_minimized() {
                    window.set_minimized(false);
                }
                window.set_focus();
                let _ = webview.focus();
            }
            next = Instant::now() + TICK;
        }
        let mut wake = next;
        if let Some(m) = &mut meter {
            if Instant::now() >= next_meter {
                next_meter = m.poll();
            }
            wake = wake.min(next_meter);
        }
        *flow = ControlFlow::WaitUntil(wake);
    });
    // WebView2 must release its controller before its parent window is destroyed.
    drop(meter);
    drop(webview);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stays_on_the_local_dashboard_across_hash_navigation() {
        let base = "http://127.0.0.1:48765/";
        assert!(dashboard_url(base, base));
        assert!(dashboard_url(base, &format!("{base}#sessions")));
        for other in [
            "http://127.0.0.1:48766/",
            "https://example.com/",
            "file:///data",
            "http://127.0.0.1:48765/api/data",
        ] {
            assert!(!dashboard_url(base, other));
        }
    }
}
