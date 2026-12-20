# InfluxDB Cost Collector (Hermes Agent Plugin)

Ships real-time per-call LLM token usage, **reconciled USD costs**, and tool durations from any Hermes Agent instance (Desktop, Mobile, CLI, Webapp, cron, subagents) directly to **InfluxDB v2** — replacing log-scraping crons with native lifecycle hooks (`post_api_request`, `post_auxiliary_call`, `post_tool_call`).

Pairs cleanly with the **Session Cost Display** Hermes Desktop plugin (`desktop-plugins/session-cost-display/`) to render clickable cost pills on every session row that drill straight into Grafana.

## Reconciled 3-Tier Pricing

To avoid silent `$0.00` billing or rate-card drift between Hermes `state.db` and InfluxDB/Grafana, each call is priced in order:

1. **Provider-reported actual cost** (`usage.cost_usd` / `provider_cost`) when present.
2. **Hermes's canonical `agent.usage_pricing.estimate_usage_cost`** — the exact same rate card Hermes writes to `session_model_usage` (provider `/v1/models` rates such as Nous, Anthropic 5m/1h cache-write tiers, Gemini context tiers, vendor direct snapshots, subscription-included `$0.00`).
3. **Cached OpenRouter `/api/v1/models` catalog** with routing-tag normalization (`:tag`, `~`, `-latest`) as fallback.

Because both `post_api_request` and `post_auxiliary_call` are hooked, main-loop turns **and** auxiliary calls (vision, compression, title generation, background review, cache warming) are all accounted for.

## Install

Copy this folder to your agent's plugins directory:

- **Linux / macOS**: `~/.hermes/plugins/influxdb-cost-collector/`
- **Windows (Hermes Desktop)**: `%LOCALAPPDATA%\hermes\plugins\influxdb-cost-collector\`

Enable it in `~/.hermes/config.yaml` (or via Settings → Plugins), then configure via `.env` or `plugin-data/influxdb-cost-collector/config.json`:

```json
{
  "url": "http://your-influxdb-host:8086",
  "token": "your-influxdb-token",
  "org": "your-org",
  "bucket": "system_metrics",
  "agent_name": "my-agent",
  "sidecar_db": true
}
```

Or in `~/.hermes/.env`:

```env
INFLUXDB_URL=http://your-influxdb-host:8086
INFLUXDB_TOKEN=your-influxdb-token
INFLUXDB_ORG=your-org
INFLUXDB_BUCKET=system_metrics
INFLUXDB_AGENT_NAME=my-agent
```

Optional:
- `OPENROUTER_API_KEY` — auto-refreshes `~/.hermes/model_pricing_cache.json` every 24h for Tier-3 fallback.
- `INFLUXDB_SIDECAR_DB=false` — disable incremental updates to `~/.hermes/session_costs.db` (enabled by default).

## InfluxDB Schema

100% compatible with the Grafana dashboards in `grafana/`:

- **`llm_api_call`** — tags: `agent`, `session`, `model`, `provider`; fields: `input_tokens`, `output_tokens`, `cache_read_tokens`, `cache_write_tokens`, `cache_pct`, `latency_s`, `cost_usd`, `cost_source`, `task`, optional `tool` / `aux_task`.
- **`tool_call`** — tags: `agent`, `session`, `tool`; fields: `duration_s`, `output_chars`.
