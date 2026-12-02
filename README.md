# Codex Usage Desk

**English** · [中文](README.zh-CN.md)

A local, read-only dashboard for Codex token usage, response speed, conversation totals, versioned cost estimates, quota observations and available manual reset credits.

## Quick start

Requires **Node.js 24.16 or later** and local Codex logs. No new API key is needed.

1. Extract or clone the project into a folder you plan to keep.
2. Run `npm ci` in that folder.
3. On Windows, double-click `setup.cmd` and choose a language and launch mode.
4. Open the start shortcut or run `start.cmd`.

The dashboard is available at **http://127.0.0.1:48765/**. On macOS or Linux, run `npm start` and open that address manually. The Windows launch wizard is Windows-only.

## Choose a launch mode

Run `setup.cmd` again to change modes, or use:

```powershell
# Desktop shortcuts: black moon to start, red moon to stop
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\setup.ps1 -Mode shortcuts -Language en

# Start quietly with Codex Desktop
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\setup.ps1 -Mode codex -Language en

# Turn off launch with Codex and use manual launch
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\setup.ps1 -Mode manual -Language en
```

- **Desktop shortcuts** create start and stop links to the current installation, with no developer-specific paths.
- **Launch with Codex** installs a lightweight watcher in the current user's Windows Startup folder. After Windows sign-in, it checks for Codex Desktop every five seconds. When the desktop app opens, it starts the dashboard service without opening a browser.
- **Manual mode** removes this installation's startup entry. The watcher exits at its next check. Existing desktop shortcuts are kept.

Launch with Codex is off by default and requires an explicit choice. It does not change Codex settings or inspect conversations. App-server, CLI and reset-credit query processes do not trigger it. A manual dashboard stop is respected until Codex Desktop is opened again; closing Codex does not forcibly stop the dashboard.

The default detector recognizes the Microsoft Store `OpenAI.Codex` desktop application, whose process may be named ChatGPT. For another installation type, pass `-CodexPath "full-path-to-desktop-app.exe"`. If you move the installation, run setup from its new location; selecting manual mode in the old folder first removes its startup entry.

## Interface language

Choose **中文 / English** at the top of the page. The preference stays in that browser. Changing language reloads the page while preserving saved date/chart preferences. Session titles, project and agent names, model IDs and ledger values are never translated or rewritten. Language does not change the reporting time zone: all date ranges use **Asia/Shanghai**.

## Personal backgrounds

Open **Appearance**. Use **Change** under Dark background or Light background to choose a PNG, JPEG or WebP image up to 25 MB. **Follow theme** uses the matching image automatically. **Restore** switches one slot back to its bundled illustration. Images stay in IndexedDB for the current browser profile and dashboard address. Clearing site data also clears personal images.

## Features and scope

| Feature | Behavior |
| --- | --- |
| Overview | Today, 7-day and 30-day token, cache, output and estimated-cost summaries |
| Conversation totals | Main sessions plus all explicitly related nested subagents, with each response counted once; optional agent-only view |
| Response details | Search, sort, freeze, pagination, CSV export and inspectable cost formulas |
| Cost estimates | Original recorded model, tier, context and price version; current prices never reprice frozen amounts |
| Speed | Generation speed, speed including wait and whole-window throughput; missing timing never removes usage |
| Quota | Remaining percentage, automatic reset time and observation age from local logs |
| Quota history | On-demand 24-hour, 7-day and 30-day views collected after activation, without a startup log rescan |
| Manual reset credits | Available reset count and last query time; an account read happens only when you click Refresh |

Total tokens are input + output. Cached tokens are a subset of input; reasoning tokens are a subset of output. Costs are **API-equivalent estimates in USD**, not subscription charges or official bills. Unpriced responses remain unknown, not free.

The overview uses pinned `ccusage 20.0.30` snapshots. Session and response analytics use the response index, so coverage and update times can differ. Overview auto-refresh runs at most once every 15 minutes; incremental collection continues independently. The recent-response table contains 200 records, while session details use the full index for the selected range.

Fast is identified from the logged tier and priced using the corresponding model/tier rates. Missing tiers are labelled as Standard assumptions. A service downgrade that is absent from the logs cannot be verified.

## Read-only reset-credit queries

The dashboard uses an installed native Codex client, starts a short-lived stdio app-server, and sends only initialization and `account/rateLimits/read`. The authoritative count is `rateLimitResetCredits.availableCount`, never the length of the detail array.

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
| `CODEX_DESK_CODEX_BIN` | Optional native Codex executable used for reset-credit queries |

Never upload `.state`, raw logs, credentials, keys or `.env` files. The release packager copies an explicit file set and checks for common secret formats and developer-specific paths. Public price checks access official OpenAI documentation; account queries occur only on a manual reset-credit refresh.

The desktop-follow configuration always stays in the installation's `.state/launch.json`, independently of `CODEX_DESK_STATE`.

## Develop and package

```text
npm ci
npm test
npm run package
```

Tests cover usage/timing independence, deduplication, frozen prices, nested agents, quota history, read-only reset-credit requests, locale coverage and Windows launch settings. Release files are written to `dist/` and contain source, the lockfile and assets, without installed dependencies or personal data. Packaging on Windows uses the system PowerShell ZIP support.

Code is MIT-licensed. The background illustrations are **not** covered by the MIT license; see [asset provenance](public/assets/README.md).
