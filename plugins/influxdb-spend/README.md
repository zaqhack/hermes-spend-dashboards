# InfluxDB & Grafana Spend Suite (Unified Agent + Desktop Package)

One-command install combining **Plugin #2 (InfluxDB Cost Collector)** and **Plugin #3 (InfluxDB & Grafana Desktop Bridge)** into a single paired Hermes package.

Pairs with **Plugin #1 (`session-cost-display`)** to upgrade sidebar session cost pills into settled InfluxDB totals with one-click Grafana drill-down inside Hermes Desktop's Preview Pane.

## Install

```bash
hermes plugins install zaqhack/hermes-spend-dashboards/plugins/influxdb-spend
hermes plugins enable influxdb-spend
```

Hermes automatically adopts the `desktop/` companion into `desktop-plugins/` and pairs both halves in Settings → Plugins.
