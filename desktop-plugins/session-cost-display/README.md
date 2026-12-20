# Session Cost Display (Hermes Desktop Plugin)

Renders **clickable settled-cost pills** (`$0.40`, `$10.56`, `$0.00`) on every session row in Hermes Desktop's Chats sidebar, backed by **InfluxDB v2**, with one-click drill-down into **Grafana** directly inside Desktop's Preview Pane.

Pairs with [`agent-plugins/influxdb-cost-collector/`](../../agent-plugins/influxdb-cost-collector/) and the Grafana dashboards in [`grafana/`](../../grafana/).

## Features

- **Clickable Cost Pills (`SESSION_ROW_AREAS.leading`)**: Fixed-width tabular-nums pill before every session title — green when settled, amber above your high-spend threshold, muted gray `$0.00` when unpriced (keeps titles aligned).
- **Time-Bounded Grafana Deep Links**: Uses a single batched Flux `reduce()` query to capture each session's exact `first` and `last` API call timestamps, opening Grafana filtered to `var-session=<id>` with `from=first-5m&to=last+5m` (no sliding-window drift, uid-only `/d/<uid>` path).
- **Opens Inside Desktop**: Click any pill to open Grafana in Hermes Desktop's **Preview Pane** (`Ctrl+Click` / `Cmd+Click` for external browser, or switch default in settings). Clicking a pill never switches your active chat.
- **Status Bar Chip & `/session-costs` View**: Shows active session spend + 24h fleet total, per-agent 24h breakdown, and one-click Fleet Aggregate Grafana launcher.

## Install

Copy `plugin.js` into your Hermes Desktop plugins folder:

- **Linux / macOS**: `~/.hermes/desktop-plugins/session-cost-display/plugin.js`
- **Windows**: `%LOCALAPPDATA%\hermes\desktop-plugins\session-cost-display\plugin.js`

Hermes Desktop hot-reloads the folder automatically (or press `⌘K` / `Ctrl+K` → **Reload desktop plugins**).

Click the **cost setup** chip in the bottom-right status bar (or open `/session-costs`) to enter your InfluxDB URL/org/bucket/token and Grafana Base URL. Settings persist in `ctx.storage`.
