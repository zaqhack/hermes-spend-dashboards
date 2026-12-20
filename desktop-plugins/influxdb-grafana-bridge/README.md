# InfluxDB & Grafana Spend Bridge (Plugin #2 — Desktop Companion)

Optional companion plugin for [`session-cost-display`](../session-cost-display/) (Plugin #1) that connects Hermes Desktop to your **InfluxDB v2 + Grafana** spend stack (fed by [`agent-plugins/influxdb-cost-collector`](../../agent-plugins/influxdb-cost-collector/)).

## What it adds on top of Plugin #1

- **Settled Fleet Costs**: Queries InfluxDB v2 in one batched Flux `reduce()` call and automatically upgrades Plugin #1's sidebar pills to green settled totals with API call counts.
- **Clickable Pills → Preview Pane Grafana**: Clicking any settled pill opens that session's Grafana dashboard (`ai-usage-tracking`, uid-only `/d/<uid>`) bounded to `firstCall - 5m` → `lastCall + 5m` right inside Desktop's Preview Pane (`Ctrl+Click` / `Cmd+Click` for external browser).
- **24h Fleet Spend Chip & `/influxdb-grafana` View**: Per-agent 24h breakdown, one-click **Fleet Grafana** launcher (`ai-fleet-aggregate`), and full InfluxDB + Grafana settings persisted in `ctx.storage`.

## Install

Copy `plugin.js` into your Hermes Desktop plugins folder alongside `session-cost-display`:

- **Linux / macOS**: `~/.hermes/desktop-plugins/influxdb-grafana-bridge/plugin.js`
- **Windows**: `%LOCALAPPDATA%\hermes\desktop-plugins\influxdb-grafana-bridge\plugin.js`

Click the **influx setup** chip in the bottom-right status bar (or open `/influxdb-grafana`) to enter your InfluxDB URL/org/bucket/token and Grafana Base URL.
