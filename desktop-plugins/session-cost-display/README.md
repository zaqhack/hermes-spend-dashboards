# Session Cost Display (Plugin #1 — Pure UI, Standalone)

Adds compact, fixed-width **session cost pills** (`$0.40`, `$10.56`, `$0.00`) to every session row in Hermes Desktop's Chats sidebar — with **zero external dependencies**. No InfluxDB, no Grafana, no collector required.

## How it works

- Reads local persisted session costs (`actual_cost_usd` / `estimated_cost_usd`) directly from Hermes across every connected agent (`host.agents()` + `host.listPersistedSessions()`), summing rotated auto-compression lineage segments (`lineage_root_id`) so totals don't split.
- Streams live cost updates for the focused session via `host.state.focusedUsage`.
- Color-codes pills automatically:
  - **Green** — settled / actual cost
  - **Slate** — local Hermes estimate
  - **Amber** — high spend (above your configurable threshold)
  - **Muted `$0.00`** — unpriced rows (toggleable, keeps titles aligned)

## Optional: Upgrade with Plugin #2 (InfluxDB + Grafana)

If you also install [`desktop-plugins/influxdb-grafana-bridge/`](../influxdb-grafana-bridge/) + [`agent-plugins/influxdb-cost-collector/`](../../agent-plugins/influxdb-cost-collector/), they automatically hook into `window.__hermesSessionCostBus` to:
- Upgrade pills with settled InfluxDB totals across your whole fleet
- Make every pill **clickable** to open that session's time-bounded Grafana dashboard inside Desktop's Preview Pane

## Install

Copy `plugin.js` into your Hermes Desktop plugins folder:

- **Linux / macOS**: `~/.hermes/desktop-plugins/session-cost-display/plugin.js`
- **Windows**: `%LOCALAPPDATA%\hermes\desktop-plugins\session-cost-display\plugin.js`

Hermes Desktop hot-reloads automatically (or `Ctrl+K` / `⌘K` → **Reload desktop plugins**).
