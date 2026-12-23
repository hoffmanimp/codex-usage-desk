# Codex Usage Desk

**English** · [中文](README.zh-CN.md)

A local, read-only dashboard for Codex token usage, response speed, conversation totals, versioned cost estimates, quota observations and available manual reset credits.

## Quick start

The Windows x64 package includes the Rust application, embedded interface and a pinned ccusage executable. It uses local Codex logs and the [Microsoft Edge WebView2 Runtime](https://developer.microsoft.com/microsoft-edge/webview2/). You can run the package without Chrome, Node.js, Rust or an API key.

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
| Cost estimates | Original recorded model, tier, context and price version; current prices never reprice frozen amounts |
| Speed | Generation speed, speed including wait and whole-window throughput; missing timing never removes usage |
| Quota | Remaining balance, reset time and observation age for each reported window |
| Quota history | On-demand 24-hour, 7-day and 30-day views collected after activation, without a startup log rescan |
| Manual reset credits | Available reset count and last query time, fetched together with quota |

Total tokens are input + output. Cached tokens are a subset of input; reasoning tokens are a subset of output. Costs are **API-equivalent estimates in USD**, not subscription charges or official bills. Unpriced responses remain unknown, not free.

The overview uses pinned `ccusage 20.0.30` snapshots. Session and response analytics use the response index, so coverage and update times can differ. Overview auto-refresh runs at most once every 15 minutes; incremental collection continues independently. The recent-response table contains 200 records, while session details use the full index for the selected range.

Fast is identified from the logged tier and priced using the corresponding model/tier rates. Missing tiers are labelled as Standard assumptions. A service downgrade that is absent from the logs cannot be verified.

## Check the five-hour limit and reset credits

If the quota card shows only a weekly limit, click **Check quota**. When there are multiple categories, the menu lists the windows reported for each one. If neither source reports a five-hour limit, the dashboard flags it as missing. A weekly balance cannot tell you the five-hour balance.

When a log updates just one window, the card keeps the other active reading with its original timestamp. After a reset, it waits for a new reading. Initial indexing can surface still-active windows from before launch. History includes only actual log observations since activation. Manually queried windows stay in memory.

Both **Check quota** and **Refresh** next to reset credits start a short-lived stdio app-server through the installed native Codex client. The dashboard sends only initialization and `account/rateLimits/read`. The reset count comes from `rateLimitResetCredits.availableCount`.

- **No reset is consumed.** There is no redeem button or consumption endpoint.
- Startup and normal polling read the local cache only.
- Manual queries are single-flight, have a 30-second cooldown and a 15-second timeout.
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

Never upload `.state`, raw logs, credentials, keys or `.env` files. The release packager copies an explicit file set and checks for common secret formats and developer-specific paths. Public price checks access official OpenAI documentation. Only a manual quota or reset-credit check triggers an account query.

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
