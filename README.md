# Codex Usage Desk

**English** · [中文](README.zh-CN.md)

A local, read-only dashboard for Codex, Pi, DeepSeek Harness, Claude Code and Antigravity. Switch between separate usage, task and speed reports and see the selected agent’s remaining quota beside the Windows weather button.

## Quick start

The Windows x64 package includes the Rust application, embedded interface and a pinned ccusage executable. It uses local session logs and the [Microsoft Edge WebView2 Runtime](https://developer.microsoft.com/microsoft-edge/webview2/). You can run the package without Chrome, Node.js, Rust or an API key.

1. Download the file ending in `windows-x64.zip` from [GitHub Releases](https://github.com/hoffmanimp/codex-usage-desk/releases/latest). Extract the full folder to a writable location.
2. Double-click **`codex-usage-desk.exe`** or `start.cmd` to open the standalone window. Opening it again restores the same window. Keep the `bin` directory alongside the application.
3. Close the window with **×**, **Alt+F4** or **Ctrl+W** to stop the local server and collector. Minimizing or reloading keeps them running. You can also use `stop.cmd`.

**Upgrading** — Run the old `stop.cmd` first. Back up `.state`, then copy the contents of the new inner folder into the old installation. Keep the existing state path to reuse your ledger, prices and checkpoints. The window has a separate WebView2 profile. Select your preferred language, appearance and personal images once in the window. Your previous browser settings stay available in browser mode.

For a browser tab, run `start.cmd --browser`. For a background service only, use `start.cmd --server` (also `--no-browser`) or `codex-usage-desk.exe --server`. In these modes [the local dashboard](http://127.0.0.1:48765/) stays available after you close a browser tab. Opening the desktop app attaches to that same service and closing its window then stops the service.

## Choose a launch mode

Run `setup.cmd` again to change modes, or use:

```powershell
# Create the black moon shortcut
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\setup.ps1 -Mode shortcuts -Language en

# Start quietly with Codex Desktop
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\setup.ps1 -Mode codex -Language en

# Turn off launch with Codex and use manual launch
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\setup.ps1 -Mode manual -Language en
```

- Choose **Create a black moon shortcut** in `setup.cmd` to open or restore the app with one desktop icon. Close the window to stop the service. Running setup again updates this installation’s existing launch shortcut.
- **Launch with Codex** installs a lightweight watcher in the current user's Windows Startup folder. After Windows sign-in, it checks for Codex Desktop every five seconds. When the desktop app opens, it starts the dashboard service without opening a browser.
- **Manual mode** removes this installation's startup entry. The watcher exits at its next check. Existing desktop shortcuts are kept.

Launch with Codex is off by default and requires an explicit choice. It does not change Codex settings or inspect conversations. App-server, CLI and reset-credit query processes do not trigger it. A manual dashboard stop is respected until Codex Desktop is opened again; closing Codex does not forcibly stop the dashboard.

The default detector recognizes the Microsoft Store `OpenAI.Codex` desktop application, whose process may be named ChatGPT. For another installation type, pass `-CodexPath "full-path-to-desktop-app.exe"`. If you move the installation, run setup from its new location; selecting manual mode in the old folder first removes its startup entry.

## Switch agents

Select the agent name next to the moon in the top left. The app remembers your choice and opens the selected agent’s overview, tasks, speed, response list and quota history. Each mode has its own usage index, deduplication, period selection, pause state and speed samples. Language, appearance and the taskbar switch are shared.

| Mode | Default log directory | Optional root override |
| --- | --- | --- |
| Codex | `~/.codex/sessions`, `~/.codex/archived_sessions` | `CODEX_HOME` |
| Pi | `~/.pi/agent/sessions` | `PI_CODING_AGENT_DIR` |
| DeepSeek Harness (`dsh`) | `~/.dsh/sessions` | `DSH_HOME` |
| Claude Code | `~/.claude/projects` | `CLAUDE_CONFIG_DIR` |
| Antigravity (`agy`) | `~/.gemini/{antigravity,antigravity-cli,antigravity-ide}/brain` | `AGY_HOME` |

Pi, DeepSeek Harness, Claude Code and Antigravity index the last 90 days of JSONL sessions on first use, including Zstandard archives. Select **Last 90 days** to see older activity. Each index lives at `.state/agents/<mode>/timing.sqlite`. Local API requests can specify `?mode=pi`, `?mode=dsh`, `?mode=claude` or `?mode=agy`. The default is Codex. The `CODEX_DESK_STATE` override applies to all modes.

- Input includes uncached, cache-read and cache-write tokens. Output includes reasoning. Repeated Claude Code messages with the same session and message ID count once.
- Effective speed requires elapsed time. Generation speed also requires a streaming interval. The DeepSeek Harness reader matches step and first-output timestamps. Responses without timings still count toward usage.
- The four other modes use USD costs reported by their own logs. The ccusage snapshots, historical base rates and reset credits described below apply only to Codex.

## Antigravity

Select **Antigravity** in the top-left menu. Its initial view covers 30 days. The dashboard reads generated `<conversation>/.system_generated/logs/transcript.jsonl` files under each brain directory, falling back to `transcript_full.jsonl`. It deduplicates mirrored step IDs, includes context summaries and failed steps with explicit counters, and groups subagents under their parent. It reads optional titles from the local summary database into memory. Prompt text and thinking text stay out of the index. Missing costs, timings and separate reasoning counts stay unknown.

Quota requires a signed-in [Antigravity CLI](https://antigravity.google/docs/cli/reference/) with `agy usage --json`. The dashboard checks on first selection and every five minutes by default while this mode is active. Change its interval or select **Manual only** independently of Codex. Switch between available model groups on the quota card. The taskbar and forecasts follow the selected group. Missing reset times stay unknown.

The CLI is optional for local usage and is distributed separately. The dashboard searches the regular install directories, PATH and `%LOCALAPPDATA%\CodexUsageDesk\tools\agy`. You can also pipe a [status line](https://antigravity.google/docs/cli/statusline/) payload or the CLI usage JSON to `codex-usage-desk.exe --statusline agy`. Only model group identifiers, quota percentages and timestamps are retained. If using this feed alone, select **Manual only**.

## Taskbar quota

The Windows 11 desktop app shows a click-through overlay in the space between Weather and Start on the primary taskbar. It shows **percent remaining** for the week and five hours, in that order. The overlay stays visible when minimized and closes with the app. It hides if Weather is off, the space is too narrow or the taskbar cannot be located. To turn it off, open the collection status menu and clear **Show quota on taskbar**. Browser and server-only modes do not create an overlay.

Open **Collection status → Taskbar settings** for a live preview. Changes apply immediately and are saved per agent and quota category. **Reset to defaults** restores the original selections.

- **Show limits** defaults to Auto, which displays available windows. You can also select only the weekly or five-hour window. Missing or expired windows are hidden. Exhausted limits still show `0%`.
- **Display** defaults to estimated time left below each balance. For example, `≈ 3h 20m` means about three hours and twenty minutes remain at the current pace. **To reset** means the quota should last until reset. You can also show percentage used per hour or just the balances. If a forecast is unavailable, the balance remains visible.
- **Lookbacks** follow the overview by default. Choose separate lookbacks for weekly and five-hour taskbar forecasts without triggering any additional account queries.

The overlay follows the Windows system theme. In narrow gaps it drops the icon, then the forecasts, and hides if the balances cannot fit. Quotas come from the selected agent’s explicit observations. Both may be absent when logs contain only token counts.

Claude Code users can optionally pipe the [status line](https://code.claude.com/docs/en/statusline) JSON into `"path/to/codex-usage-desk.exe" --statusline claude`. Use the full installation path. If you already use a status line, forward the same input from that script and discard the command’s output to preserve its display. The dashboard leaves client settings unchanged.

The command prints remaining percentages and saves only the numeric `used_percentage` and `resets_at` (Unix seconds) fields of `rate_limits.five_hour` and `rate_limits.seven_day` to `.state/agents/claude/quota.json`. Pi and DeepSeek Harness extensions can forward the same format using `--statusline pi` or `--statusline dsh`. If you override the state directory, use the same override for the command and the dashboard.

## Desktop overview

The top navigation jumps to tasks, speed and individual responses. Select the collection status to check CPU, memory and log warnings or to pause and resume collection. Language, appearance and theme controls sit above the artwork.

- **Today** groups indexed responses by completion hour in Beijing time. The summary figures keep using the ccusage snapshot. Coverage and update times can differ. Select the last 7 or 30 days for daily totals.
- Toggle the legend to isolate cached input, uncached input or output. Focus the chart and use the arrow keys to inspect bars. Escape closes the tooltip.
- **Usage by model** lists the three largest models and groups the remainder. Select **Details** for exact counts for every model.

## Interface language

Choose **中文 / English** at the top. The preference stays in the current desktop or browser profile. Changing language reloads the page while preserving saved date and chart preferences. Session titles, project and agent names, model IDs and ledger values are never translated or rewritten. All date ranges use **Asia/Shanghai**.

## Personal backgrounds

Open **Appearance**. Use **Change** under Dark background or Light background to choose a PNG, JPEG or WebP image up to 25 MB. **Follow theme** uses the matching image automatically. **Restore** switches one slot back to its bundled illustration. Images stay in IndexedDB for the current desktop or browser profile and dashboard address. Clearing site data also clears personal images.

## Features and scope

| Feature | Behavior |
| --- | --- |
| Overview | Today, 7-day and 30-day token, cache, output and estimated-cost summaries |
| Conversation totals | Main sessions plus all explicitly related nested subagents, with each response counted once; optional agent-only view |
| Response details | Search, sort, freeze, pagination, CSV export and inspectable cost formulas |
| Usage equivalent | Base rates from the original model, speed and price version at every context length |
| Speed | Generation speed, speed including wait and whole-window throughput; missing timing never removes usage |
| Quota | Remaining balance, reset time and observation age for each reported window |
| Quota history | On-demand 24-hour, 7-day and 30-day views collected after activation, without a startup log rescan |
| Manual reset credits | Available reset count and last query time, fetched together with quota |

Total tokens equal input plus output. Cached tokens are included in input and reasoning tokens in output. **Usage equivalent** uses [base prices](https://developers.openai.com/api/docs/pricing) for each model and speed at all context lengths. Dollar estimates are for comparison only. Check the account percentage for actual quota use. Missing rates leave the response unpriced.

The overview takes token counts from pinned `ccusage 20.1.4` snapshots, updated at most once every 15 minutes. Dollar estimates and session details use the continuously updated response index. Coverage and update times may differ. The recent-response table contains 200 records. Session details use the full index for the selected range.

Open the usage card’s help to see how much came from cached input. On upgrade, the app recalculates historical long requests at their original base rates. Token categories, model, speed, cache write duration and price version are preserved. Missing historical versions leave those requests unpriced. Later price updates apply to future requests.

Fast is identified from the logged tier and priced using the corresponding model/tier rates. Missing tiers are labelled as Standard assumptions. A service downgrade that is absent from the logs cannot be verified.

## Weekly capacity and Work usage

**Codex → Overview** shows the estimated cycle total, local usage and remaining allowance in base USD below the usage cards. This row follows the account’s weekly reset even when switching the overview between today, seven days and thirty days. Expand **Details** in place to inspect the estimate, shared usage, past cycles and calibration. Switching units inside Details only affects the expanded content.

The overview automatically reads up to 30 days of local sessions. The first scan can take tens of seconds. The index stays in memory and updates incrementally. The replay makes no account requests. The rest of the app keeps its existing refresh settings. Choose **Credits** under taskbar settings to display a weekly estimate beside the observed balance when available.

- Local credits use the [OpenAI credit rate card](https://help.openai.com/en/articles/12642688-chatgpt-rate-card-for-plus-pro-and-business) as weights and the [included usage speed multipliers](https://learn.chatgpt.com/docs/pricing) checked on December 29, 2026. Request and turn tags take precedence over earlier same-model thread settings. The app flags standard-speed assumptions.
- **Base USD** estimates subscription usage without a long-context surcharge. The replay uses each response’s original model, speed, price version and token categories at short-context rates. With complete coverage, the cycle’s local base dollars per credit convert capacity and remaining credits. Missing rates leave only a subtotal. This assumption is for comparison. The account percentage remains authoritative.
- Overview, charts, sessions, recent responses and exports use the same base prices. Weekly replay groups activity by account and reset time. Overview ranges use local records by date, so coverage may differ. Offline JSON reports the subtotal as `baseUsd` and the number of priced responses as `baseUsdCount`. Weekly and five-hour projections use observed changes in the respective quota percentages, independently of the dollar estimate.
- Replay selects the latest observed account, groups weekly readings by plan and reset time, and uses the midpoint of each single percentage step. Multi-point jumps and gaps of at least five hours start new runs. The model requires five comparable changes, allows nonnegative background consumption and uses same-account catalog timestamps as hints. The single-step median is diagnostic only. Ambiguous data stays pending.
- Early resets close the prior cycle. Late readings cannot refill an exhausted cycle. Sustained changes can produce a new estimate for the latest segment. Split, incomplete and mixed-model cycles and those with under 30 points of net movement are excluded from history. Below 5% usage, two to six eligible cycles can supply a reference for the same account, plan and model.
- Work and other shared usage is the estimated total change minus local credits over matching observations. Only attribute the residual to Work when that and local Codex were your only uses. The displayed range accounts for percentage rounding only. Other devices, Chat, delayed reporting and shared use proportional to local spend can bias the result. This cannot establish a bill or a purchased credit balance.
- To calibrate, select a completed interval with only local Codex usage. The selection lasts until exit. Times use the local time zone. The design was informed by [HemoQuota PR #5](https://github.com/Small-tailqwq/HemoQuota/pull/5).

For fully offline JSON output, run the following in the installation folder. No server, login lookup, network checks or ledger writes are involved. Repeat the optional `--codex-only FROM TO` argument for additional confirmed intervals. Use zoned RFC 3339 times with an inclusive start and exclusive end.

```powershell
.\codex-usage-desk.exe --local-codex | Out-String
.\codex-usage-desk.exe --local-codex --codex-only 2026-12-25T08:00:00+08:00 2026-12-25T12:00:00+08:00 | Out-String
```

## Quota forecasts

In **Quota remaining**, use the menu next to **Forecast**. The weekly lookback defaults to **1 hour** and offers 15 or 30 minutes and 1, 2, 3, 6, 12 or 24 hours. The five-hour lookback defaults to **2 hours** and offers 15 or 30 minutes and 1, 2 or 5 hours. Each dashboard stores these choices separately by agent, category and window.

- Each forecast uses the most recent percentage per minute in the current reset cycle. The average pace includes idle time. A weekly-only report shows only the weekly forecast. The calculation makes no assumptions about plan capacity, token prices or previous cycles.
- At the current pace, the card estimates time left and when quota would run out, or the balance expected at reset. Hover to see the actual span of readings. The selected range is a maximum.
- Forecasts need at least three distinct minutes of observations spanning ten minutes. Resets and abrupt changes start a new series. A sustained shift in five-hour usage can shorten the fit to the last 20 minutes. After 15 minutes without a reading, a projected deadline in the past, or no net consumption, the card withholds the depletion time. Workloads and service limits can change.

## Check for app updates

Open the collection status menu in the top bar and choose **Check for updates**. The app checks the latest stable GitHub release on demand and shows version numbers and release notes. No account details, logs or usage data are sent with the request. The release link opens in your browser. Follow the upgrade instructions above to install a new version.

## Check the five-hour limit and reset credits

Use the menu on the top right of **Quota remaining** in Codex mode. Choose **1, 3, 5, 10 or 30 minutes** or **Manual only**. The default is **5 minutes**. The setting persists in `quota-refresh.json` in the data directory, independently of the dashboard’s local display interval. The circular arrow runs a manual check. A successful check restarts the timer.

- The desktop window keeps checking while minimized. Switching to another agent or pausing collection suspends automatic account checks. Closing the window stops them. Running only the server does not initiate a check. Browser-only mode requires recent polling from an active Codex page.
- The dashboard checks the original timestamps of the five-hour and weekly readings separately within the same category. If both are current within the selected interval and neither has reset, the account check waits until the first reading needs an update. A weekly update cannot extend an older five-hour reading.
- If a reading is missing or stale, one read-only request checks both limits and the reset count. Failed checks retain the previous values and double the delay up to 60 minutes. The next success restores the selected interval.
- **Manual only** stops automatic account requests. Local logs continue updating the display. A missing five-hour value cannot be inferred from a weekly balance.

When a log updates just one window, the card keeps the other active reading with its original timestamp. After a reset, it waits for a new reading. Initial indexing can surface still-active windows from before launch. History includes only actual log observations since activation. Account readings stay in memory.

Automatic and manual checks start a short-lived stdio app-server through the installed native Codex client. The dashboard sends only initialization and `account/rateLimits/read`. The reset count comes from `rateLimitResetCredits.availableCount`.

- **No reset is consumed.** There is no redeem button or consumption endpoint.
- Automatic and manual checks share a limit of one request at a time, a 30-second cooldown and a 15-second timeout.
- A real zero is shown as zero; missing data stays unknown. Failures retain the previous count and timestamp.
- Codex handles authentication. The dashboard stores no keys, credit IDs or account details. Refresh after changing the signed-in account.

[Official protocol reference](https://learn.chatgpt.com/docs/app-server#6-rate-limits-chatgpt)

## Data and configuration

Usage is read from `.jsonl` and `.jsonl.zst` logs under `CODEX_HOME`; original logs remain read-only. Numeric indexes, historical prices, quota observations and caches live in `.state/`. Launch configuration and language changes do not reprice frozen costs.

| Variable | Default / purpose |
| --- | --- |
| `CODEX_HOME` | `.codex` under the user home directory; logs and Codex login context |
| `CODEX_DESK_PORT` | `48765`; listens on `127.0.0.1` only |
| `CODEX_DESK_STATE` | `.state` under the project; override for a separate data directory |
| `CODEX_DESK_CODEX_BIN` | Optional native Codex executable used for quota and reset-credit queries |
| `CODEX_DESK_AGY_BIN` | Absolute path to the native agy executable for quota queries |
| `AGY_HOME` | Antigravity log root, either the shared .gemini directory, one client data directory or its brain directory |

Never upload `.state`, raw logs, credentials, keys or `.env` files. The release packager copies an explicit file set and checks for common secret formats and developer-specific paths. Public price checks access official OpenAI documentation. In Codex mode the app checks account limits automatically when needed. Select **Manual only** to turn this off.

The desktop-follow configuration always stays in the installation's `.state/launch.json`, independently of `CODEX_DESK_STATE`.

## Develop and package

Source builds require Rust 1.92 or later, a C/C++ toolchain and Node.js 24.16 or later. On Windows use x64 MSVC and the Windows SDK. npm supplies pinned ccusage, UI tests and packaging tools. Rebuild after changing embedded web assets.

```text
npm ci
cargo run --release --locked
```

Stop the server before running these checks. On Windows x64 the packaging command writes a ZIP, SHA-256 checksum and file manifest to `dist/`. The matching Git tag contains the source.

```text
cargo fmt --all --check
cargo clippy --locked --all-targets -- -D warnings
npm test
npm run package
```

For optional maintenance of early generation timings, stop the app and preview `.\codex-usage-desk.exe --repair-timing`. Add `--apply` to back up old timings and update matching timing fields. Usage and frozen charges remain unchanged.

Code is MIT-licensed. The background illustrations are **not** covered by the MIT license; see [asset provenance](public/assets/README.md).
