# Changelog

## 0.10.0

- Show the estimated weekly total, local usage and remaining allowance in base USD on Overview. The current cycle loads automatically and stays independent of the date filter. Expand Details in place to see the last 30 days of cycles and calibrate estimates. A read-only JSON command is available for offline use.
- Use one base-rate estimate for Codex across the overview, daily and hourly charts, sessions, individual responses, exports and weekly replay. Recalculate historical long requests with their original model, tier and price version. Show the cached-input share in the overview help.
- Match weekly expenses by response ID even when delivery and usage timestamps straddle the history cutoff. Keep the weekly and five-hour forecasts tied to observed percentages.
- Compare shared consumption with local Codex credits over the same observations. Attribute the difference to Work only when the user confirms that no other usage applied. Show rounding uncertainty.
- Add an optional weekly credit estimate to the Windows taskbar. Existing percentage and time settings remain the default.
- Exclude delivery bursts before they can distort the speed baseline. Compare headline rates on matched responses, preserving valid elapsed times and all token and cost records.

## 0.9.1

- Keep the Windows quota meter visible when the taskbar refreshes or you switch apps. Restore its stacking order without moving the window or taking focus.
- Retry brief taskbar measurement failures and recheck the available space after shell animations. Hide the meter when the taskbar is hidden, another window covers the gap or the space is too small. Quota polling keeps its existing schedule.

## 0.9.0

- Add Antigravity as an isolated mode for desktop, IDE and agy CLI transcripts. Track model usage, cache reads, context summaries and parent/child conversations without counting mirrored steps twice.
- Read model-group limits through the optional `agy usage --json` command or a status-line feed. Choose an independent refresh interval and follow the selected group on the Windows taskbar. Forecasts use real percentage readings and reset times.

## 0.8.0

- Show projected time left below Windows taskbar balances. Preview the layout, choose which limits to show, switch to hourly usage or balances only, and adjust the taskbar lookbacks independently of the overview.
- Estimate time to quota exhaustion or the balance at reset from recent percentage readings. Set weekly and five-hour lookbacks independently. The defaults are one and two hours, respectively.
- Keep predictions separate across agents, categories and reset cycles. Pause after discontinuities and adapt the five-hour estimate to sustained changes in usage.
- Check for stable app updates from the collection menu. Review release notes in the current language when available and open the GitHub release page for a manual download.

## 0.7.1

- Check Codex quota every five minutes by default, including while the Windows desktop app is minimized. Choose 1, 3, 5, 10 or 30 minutes or Manual only. The selection survives restarts.
- Use fresh local five-hour and weekly readings to skip account calls. Both windows retain their original observation times.
- Keep the manual refresh button, prevent overlapping requests and back off up to an hour after repeated failures.
- Update the bundled ccusage offline catalog to 20.1.4, including GPT-6.2 Astra, GPT-6.2 Sol and GPT-6.3 Astra. Rebuild old overview snapshots after the upgrade and keep historical charges unchanged.
- Restore official price synchronization for the new long-context threshold format.

## 0.7.0

- Switch between Codex, Pi, DeepSeek Harness and Claude Code. Each mode keeps its own usage index, speed samples, quota history and costs.
- Add a 90-day view for the new modes, including compressed DeepSeek Harness sessions and Claude Code message deduplication.
- Show weekly and five-hour quota remaining next to Weather on compatible Windows 11 taskbars. The transparent overlay follows the selected mode and Windows theme, hides missing or expired limits and stays visible when minimized.
- Accept optional numeric quota observations from a status line without changing agent settings.
- Include cache writes in per-model cache hit rates and distinguish missing costs from partial coverage.

## 0.6.0

- The Windows app opens in its own WebView2 window. Launch the executable again to restore it, including when the service was started by the Codex follower.
- Setup creates a single black moon shortcut to open or restore the window.
- Closing the window stops collection and releases the local port. Reloads, language changes and minimizing keep the app running.
- Use `start.cmd --browser` for a regular tab or `start.cmd --server` for background collection. The desktop window stores appearance preferences and custom backgrounds separately from your browser.

## 0.5.2

- Keep five-hour and weekly readings separate when a log omits a window or changes their order. Earlier readings retain their timestamps and never create extra history points.
- Show active readings during first indexing and recover recent five-hour readings from older local indexes.
- Added **Check quota** to the desktop card. It shares one read-only request with reset credits and indicates when a five-hour limit was unavailable.

## 0.5.1

- The period selector now slides between equally sized options. Use the arrow keys, Home or End to change periods while the selector has focus.
- Added an animated sun and moon switch, a soft reveal from the switch and support for reduced motion. Saved themes load before the first paint.

## 0.5.0

- Redesigned the desktop dashboard with persistent top navigation, full-width artwork, clearer metrics and revised light and dark themes.
- Added hourly usage and estimated cost charts for today, selectable token categories, keyboard inspection and a detailed model breakdown.
- Kept daily summaries, frozen prices, local background choices and existing launch shortcuts compatible with 0.4.0.

## 0.4.0 — 2026-12-13

- Moved the local HTTP server, log collector, response index, costs, quota history and session queries to Rust. Existing 0.3.x databases and price versions remain usable.
- Added a Windows x64 package with the web UI embedded in the executable and the offline ccusage helper included. The launchers verify the running instance before signaling shutdown.
- Fixed switching between today, 7 days and 30 days while data requests are pending. Kept the previous background visible until the next image is ready.
- Added tests for partial JSONL lines, truncated archives, restarts, price continuity, timing outliers and local request validation.

## 0.3.3 — 2026-12-12

- Filtered timing outliers by model and service tier in speed charts, averages, session details and CSV exports. Generation and end-to-end timings are checked independently.
- Added a count of affected responses to the chart. Existing usage records, charges and whole-window throughput retain all output tokens.

## 0.3.2 — 2026-12-12

- Price history and recent responses now recognize model shorthand such as `63a` and `6.3 Astra`. Price history shows a message when a version has no matching models.
- The offline cost reference now names models with missing rates and labels partial estimates. If all rates are missing, it shows the estimate as unavailable.

## 0.3.1 — 2026-12-02

- Moved language, collection status and appearance controls to the left of the header artwork. Narrow screens give the controls their own row above the illustration.

## 0.3.0 — 2026-12-02

- Added separate personal backgrounds for dark and light mode, with local browser storage and per-image restore.
- Updated both bundled illustrations and their previews.
- Generalized the Windows user-profile check in release packaging.

## 0.2.0 — 2026-11-26

- Added Chinese / English interface switching, including dialogs, tooltips, errors and charts. User content and stored metrics retain their original values.
- Added a Windows setup wizard with desktop shortcuts, optional launch with Codex Desktop, and manual mode.
- Made start and stop launchers independent of the installation path. Kept the black-moon start and red-moon stop icons.
- Added source packaging with an archive file manifest, hashes and private-data exclusions.
- Included conversation totals with nested subagents, frozen cost breakdowns, quota history and read-only manual reset-credit counts developed after the initial release.
- Preserved local-only usage collection, bounded background work and existing frozen charges.

## 0.1.0

- Initial local Codex usage dashboard with response timing and versioned API-equivalent pricing.
