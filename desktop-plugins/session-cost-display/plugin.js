/**
 * Session Cost Display — Reconciled LLM session costs & Grafana drill-down
 * for Hermes Desktop.
 *
 * Queries an InfluxDB v2 instance (fed by `influxdb-cost-collector` or
 * `log_shipper.py`) in a single batched Flux reduce() query and renders:
 *   1. Clickable cost pills (`$0.40`, `$10.56`, `$0.00`) on every session row
 *      in the Chats sidebar (`SESSION_ROW_AREAS.leading`). Clicking a pill
 *      opens that session's time-bounded Grafana dashboard directly inside the
 *      Desktop Preview Pane (or external browser on Ctrl/Cmd-click).
 *   2. A compact status-bar chip showing the focused session's settled cost
 *      and the 24h fleet total, opening the `/session-costs` view.
 *   3. A `/session-costs` page with 24h per-agent fleet breakdown, one-click
 *      Grafana Fleet Aggregate launch, and full InfluxDB + Grafana settings.
 *
 * Portable across any Hermes fleet: all connection URLs, tokens, dashboard
 * UIDs, and display preferences are editable in `/session-costs` and stored
 * via `ctx.storage`.
 */
import {
  Codicon,
  PALETTE_AREA,
  ROUTES_AREA,
  SESSION_ROW_AREAS,
  Tip,
  cn,
  haptic,
  host,
  openExternalLink,
  openPreview,
  queryClient,
  usePluginI18n,
  useQuery,
  useValue
} from '@hermes/plugin-sdk'
import { jsx, jsxs } from 'react/jsx-runtime'
import { useEffect, useState } from 'react'

const ID = 'session-cost-display'
const ROUTE = '/session-costs'

const DEFAULT_CONFIG = {
  url: '',
  org: '',
  bucket: 'system_metrics',
  token: '',
  lookback: '30d',
  measurement: 'llm_api_call',
  field: 'cost_usd',
  refreshSec: 30,
  grafanaUrl: '',
  grafanaSessionUid: 'ai-usage-tracking',
  grafanaFleetUid: 'ai-fleet-aggregate',
  openTarget: 'preview', // 'preview' | 'external'
  warnThreshold: 10,
  showZeroPills: true
}

/* ------------------------------------------------------------------ */
/* InfluxDB v2 Flux query + annotated CSV parser                       */
/* ------------------------------------------------------------------ */
function parseCsvLine(line) {
  const out = []
  let cur = ''
  let inQuotes = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (inQuotes) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"'
        i++
      } else if (ch === '"') {
        inQuotes = false
      } else {
        cur += ch
      }
    } else if (ch === '"') {
      inQuotes = true
    } else if (ch === ',') {
      out.push(cur)
      cur = ''
    } else {
      cur += ch
    }
  }
  out.push(cur)
  return out
}

function parseInfluxCsv(text) {
  const rows = []
  let headers = null
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) {
      headers = null
      continue
    }
    if (line.startsWith('#')) continue
    const cols = parseCsvLine(line)
    if (!headers) {
      headers = cols
      continue
    }
    if (cols.length < headers.length) continue
    const obj = {}
    for (let i = 0; i < headers.length; i++) {
      if (headers[i]) obj[headers[i]] = cols[i]
    }
    rows.push(obj)
  }
  return rows
}

async function runFlux(cfg, flux) {
  const base = String(cfg.url || '').replace(/\/+$/, '')
  if (!base || !cfg.org || !cfg.bucket) return []
  const res = await fetch(`${base}/api/v2/query?org=${encodeURIComponent(cfg.org)}`, {
    method: 'POST',
    headers: {
      ...(cfg.token ? { Authorization: `Token ${cfg.token}` } : {}),
      'Content-Type': 'application/vnd.flux',
      Accept: 'application/csv'
    },
    body: flux
  })
  if (!res.ok) {
    const body = await res.text().catch(() => '')
    throw new Error(`InfluxDB HTTP ${res.status}${body ? `: ${body.slice(0, 120)}` : ''}`)
  }
  return parseInfluxCsv(await res.text())
}

function sanitizeFluxString(v, fallback) {
  const s = String(v || fallback || '').replace(/[^a-zA-Z0-9_.-]/g, '')
  return s || fallback
}

function parseIsoMs(s) {
  if (!s) return null
  const ms = Date.parse(s)
  return Number.isFinite(ms) && ms > 0 ? ms : null
}

async function fetchSessionCosts(cfg) {
  const bucket = sanitizeFluxString(cfg.bucket, 'system_metrics')
  const lookback = sanitizeFluxString(cfg.lookback, '30d')
  const measurement = sanitizeFluxString(cfg.measurement, 'llm_api_call')
  const field = sanitizeFluxString(cfg.field, 'cost_usd')

  // Single batched reduce() returns sum, call count, and exact session time bounds
  // so Grafana deep links never suffer from sliding default time-window drift.
  const flux = `from(bucket: "${bucket}")
  |> range(start: -${lookback})
  |> filter(fn: (r) => r._measurement == "${measurement}" and r._field == "${field}")
  |> group(columns: ["session"])
  |> reduce(
    identity: {sum: 0.0, count: 0, first: time(v: 0), last: time(v: 0)},
    fn: (r, accumulator) => ({
      sum: accumulator.sum + r._value,
      count: accumulator.count + 1,
      first: if accumulator.count == 0 or r._time < accumulator.first then r._time else accumulator.first,
      last: if accumulator.count == 0 or r._time > accumulator.last then r._time else accumulator.last
    })
  )`

  const rows = await runFlux(cfg, flux)
  const map = new Map()
  for (const r of rows) {
    const sid = (r.session || '').trim()
    const cost = Number(r.sum)
    const calls = Number(r.count) || 0
    if (sid && Number.isFinite(cost)) {
      map.set(sid, {
        cost,
        calls,
        firstMs: parseIsoMs(r.first),
        lastMs: parseIsoMs(r.last)
      })
    }
  }
  return map
}

async function fetchFleet24h(cfg) {
  const bucket = sanitizeFluxString(cfg.bucket, 'system_metrics')
  const measurement = sanitizeFluxString(cfg.measurement, 'llm_api_call')
  const field = sanitizeFluxString(cfg.field, 'cost_usd')

  const flux = `from(bucket: "${bucket}")
  |> range(start: -24h)
  |> filter(fn: (r) => r._measurement == "${measurement}" and r._field == "${field}")
  |> group(columns: ["agent"])
  |> sum(column: "_value")`

  const rows = await runFlux(cfg, flux)
  const byAgent = []
  let total = 0
  for (const r of rows) {
    const agent = (r.agent || 'unknown').trim()
    const val = Number(r._value)
    if (Number.isFinite(val) && val > 0) {
      byAgent.push({ agent, cost: val })
      total += val
    }
  }
  byAgent.sort((a, b) => b.cost - a.cost)
  return { total, byAgent }
}

/* ------------------------------------------------------------------ */
/* Helpers: session lookup, formatting, Grafana deep links             */
/* ------------------------------------------------------------------ */
function stripSessionPrefix(sessionId) {
  if (!sessionId) return ''
  const colon = sessionId.lastIndexOf(':')
  if (colon !== -1) return sessionId.slice(colon + 1)
  const slash = sessionId.lastIndexOf('/')
  if (slash !== -1) return sessionId.slice(slash + 1)
  return sessionId
}

function lookupSessionRecord(map, sessionId) {
  if (!map || !sessionId) return null
  if (map.has(sessionId)) return { sid: sessionId, ...map.get(sessionId) }
  const bare = stripSessionPrefix(sessionId)
  if (bare && bare !== sessionId && map.has(bare)) {
    return { sid: bare, ...map.get(bare) }
  }
  return null
}

function formatUsd(val) {
  if (val == null || !Number.isFinite(val)) return '$0.00'
  return '$' + val.toFixed(2)
}

function formatUsdDetailed(val) {
  if (val == null || !Number.isFinite(val)) return '$0.00'
  if (val > 0 && val < 0.01) return '$' + val.toFixed(4)
  return '$' + val.toFixed(2)
}

function buildGrafanaSessionUrl(cfg, sessionId, rec) {
  const base = String(cfg?.grafanaUrl || '').trim().replace(/\/+$/, '')
  const uid = String(cfg?.grafanaSessionUid || 'ai-usage-tracking').trim().replace(/^\/+|\/+$/g, '')
  if (!base || !uid) return null
  const sid = rec?.sid || stripSessionPrefix(sessionId)
  const params = new URLSearchParams()
  if (sid) params.set('var-session', sid)
  const padMs = 5 * 60 * 1000
  if (rec?.firstMs && rec?.lastMs) {
    params.set('from', String(Math.max(0, rec.firstMs - padMs)))
    params.set('to', String(rec.lastMs + padMs))
  } else {
    params.set('from', 'now-7d')
    params.set('to', 'now')
  }
  // Always use uid-only Grafana path (/d/<uid>) — slug URLs break behind subpath proxies
  return `${base}/d/${encodeURIComponent(uid)}?${params.toString()}`
}

function buildGrafanaFleetUrl(cfg) {
  const base = String(cfg?.grafanaUrl || '').trim().replace(/\/+$/, '')
  const uid = String(cfg?.grafanaFleetUid || 'ai-fleet-aggregate').trim().replace(/^\/+|\/+$/g, '')
  if (!base || !uid) return null
  return `${base}/d/${encodeURIComponent(uid)}?from=now-24h&to=now`
}

function openGrafanaUrl(cfg, url, label, forceExternal = false) {
  if (!url) {
    host.navigate(ROUTE)
    return
  }
  if (forceExternal || cfg?.openTarget === 'external') {
    openExternalLink(url)
    return
  }
  openPreview({
    kind: 'url',
    url,
    label,
    source: ID
  })
}

/* ------------------------------------------------------------------ */
/* Shared config + query hooks (deduplicated across all session rows)  */
/* ------------------------------------------------------------------ */
function useCostConfig(ctx) {
  return useQuery({
    queryKey: [ID, 'config'],
    queryFn: async () => {
      const saved = await ctx.storage.get('config')
      return saved && typeof saved === 'object' ? { ...DEFAULT_CONFIG, ...saved } : DEFAULT_CONFIG
    },
    staleTime: Infinity
  })
}

function useSessionCostMap(ctx) {
  const { data: cfg } = useCostConfig(ctx)
  const key = cfg ? `${cfg.url}|${cfg.org}|${cfg.bucket}|${cfg.lookback}|${cfg.measurement}|${cfg.field}` : 'none'
  const intervalMs = Math.max(10, Number(cfg?.refreshSec) || 30) * 1000
  return useQuery({
    queryKey: [ID, 'session-costs', key],
    queryFn: () => fetchSessionCosts(cfg),
    enabled: Boolean(cfg && cfg.url && cfg.org && cfg.bucket),
    refetchInterval: intervalMs,
    staleTime: Math.max(5000, intervalMs / 2),
    retry: 1
  })
}

function useFleet24h(ctx) {
  const { data: cfg } = useCostConfig(ctx)
  const key = cfg ? `${cfg.url}|${cfg.org}|${cfg.bucket}|${cfg.measurement}|${cfg.field}` : 'none'
  const intervalMs = Math.max(15, Number(cfg?.refreshSec) || 30) * 1000
  return useQuery({
    queryKey: [ID, 'fleet-24h', key],
    queryFn: () => fetchFleet24h(cfg),
    enabled: Boolean(cfg && cfg.url && cfg.org && cfg.bucket),
    refetchInterval: intervalMs,
    staleTime: Math.max(5000, intervalMs / 2),
    retry: 1
  })
}

/* ------------------------------------------------------------------ */
/* 1. Session Row Leading Clickable Pill (`sessionRow.leading`)        */
/* ------------------------------------------------------------------ */
function SessionCostPill({ ctx, sessionId }) {
  const { data: cfg } = useCostConfig(ctx)
  const { data: costMap } = useSessionCostMap(ctx)
  const rec = lookupSessionRecord(costMap, sessionId)
  const hasSettled = rec != null && rec.cost > 0

  if (!hasSettled && !cfg?.showZeroPills) return null
  if (!cfg?.url) return null

  const cost = rec ? rec.cost : 0
  const warnAt = Number(cfg?.warnThreshold) > 0 ? Number(cfg.warnThreshold) : 10
  const grafanaUrl = hasSettled ? buildGrafanaSessionUrl(cfg, sessionId, rec) : null

  const palette = !hasSettled
    ? {
        color: 'var(--ui-text-quaternary)',
        borderColor: 'color-mix(in srgb, var(--ui-stroke-secondary) 70%, transparent)',
        backgroundColor: 'transparent'
      }
    : cost >= warnAt
      ? {
          color: 'var(--ui-orange, #f59e0b)',
          borderColor: 'color-mix(in srgb, var(--ui-orange, #f59e0b) 40%, transparent)',
          backgroundColor: 'color-mix(in srgb, var(--ui-orange, #f59e0b) 12%, transparent)'
        }
      : {
          color: 'var(--ui-green, #4ade80)',
          borderColor: 'color-mix(in srgb, var(--ui-green, #4ade80) 38%, transparent)',
          backgroundColor: 'color-mix(in srgb, var(--ui-green, #4ade80) 11%, transparent)'
        }

  const tipLines = hasSettled
    ? [
        `Settled: ${formatUsdDetailed(cost)} (${rec.calls} API ${rec.calls === 1 ? 'call' : 'calls'})`,
        grafanaUrl ? 'Click for Grafana · Ctrl+Click for browser' : 'Click to configure Grafana'
      ].join(' · ')
    : 'No settled cost recorded in InfluxDB yet'

  const handleClick = (e) => {
    e.stopPropagation()
    e.preventDefault()
    if (!hasSettled) return
    haptic('tap')
    const forceExt = Boolean(e.ctrlKey || e.metaKey)
    openGrafanaUrl(cfg, grafanaUrl, `Cost · ${formatUsd(cost)}`, forceExt)
  }

  return jsx(Tip, {
    label: tipLines,
    children: jsx('button', {
      type: 'button',
      onClick: handleClick,
      disabled: !hasSettled,
      className: cn(
        'inline-flex min-w-[52px] shrink-0 items-center justify-end rounded-full border px-1.5 py-0.5',
        'font-mono text-[0.6875rem] leading-none tabular-nums transition-all',
        hasSettled ? 'cursor-pointer hover:brightness-125 active:scale-[0.97]' : 'cursor-default opacity-60'
      ),
      style: palette,
      'aria-label': tipLines,
      children: formatUsd(cost)
    })
  })
}

/* ------------------------------------------------------------------ */
/* 2. Status Bar Chip (`statusBar.right`)                              */
/* ------------------------------------------------------------------ */
function CostStatusChip({ ctx }) {
  const t = usePluginI18n(ID)
  const focusedSessionId = useValue(host.state.focusedSessionId)
  const { data: cfg } = useCostConfig(ctx)
  const { data: costMap, isError } = useSessionCostMap(ctx)
  const { data: fleet } = useFleet24h(ctx)

  const configured = Boolean(cfg?.url && cfg?.org && cfg?.bucket)
  const rec = lookupSessionRecord(costMap, focusedSessionId)
  const sessionCost = rec ? rec.cost : null
  const fleetTotal = fleet?.total

  const label = !configured
    ? t('chipSetup')
    : isError
      ? t('chipOffline')
      : sessionCost != null && fleetTotal != null
        ? `${formatUsd(sessionCost)} · 24h ${formatUsd(fleetTotal)}`
        : sessionCost != null
          ? formatUsd(sessionCost)
          : fleetTotal != null
            ? `24h ${formatUsd(fleetTotal)}`
            : t('chipLoading')

  const tip = !configured
    ? t('chipSetupTip')
    : isError
      ? t('chipErrorTip')
      : [
          sessionCost != null ? `Session: ${formatUsdDetailed(sessionCost)} (${rec.calls} calls)` : null,
          fleetTotal != null ? `Fleet 24h: ${formatUsdDetailed(fleetTotal)}` : null,
          t('chipClickHint')
        ]
          .filter(Boolean)
          .join(' · ')

  return jsx(Tip, {
    label: tip,
    children: jsx('button', {
      type: 'button',
      className: cn(
        'inline-flex h-full items-center gap-1 px-1.5 font-mono text-[0.6875rem] tabular-nums transition-colors',
        'hover:bg-(--chrome-action-hover)',
        !configured || isError ? 'text-(--ui-text-quaternary)' : 'text-(--ui-green, #4ade80)'
      ),
      style: !configured || isError ? undefined : { color: 'var(--ui-green, #4ade80)' },
      onClick: () => {
        haptic('tap')
        host.navigate(ROUTE)
      },
      children: [
        jsx(Codicon, { name: 'pulse', size: 11 }, 'icon'),
        jsx('span', { children: label }, 'lbl')
      ]
    })
  })
}

/* ------------------------------------------------------------------ */
/* 3. Config & Fleet 24h Breakdown Page (`/session-costs`)             */
/* ------------------------------------------------------------------ */
function CostSettingsPage({ ctx }) {
  const t = usePluginI18n(ID)
  const { data: cfg } = useCostConfig(ctx)
  const { data: costMap, isFetching, error, refetch } = useSessionCostMap(ctx)
  const { data: fleet, refetch: refetchFleet } = useFleet24h(ctx)

  const [form, setForm] = useState(DEFAULT_CONFIG)
  const [dirty, setDirty] = useState(false)

  useEffect(() => {
    if (cfg && !dirty) setForm(cfg)
  }, [cfg, dirty])

  const setField = (k) => (e) => {
    setDirty(true)
    const val = e.target.type === 'checkbox' ? e.target.checked : e.target.value
    setForm((f) => ({ ...f, [k]: val }))
  }

  const save = async () => {
    const next = {
      ...DEFAULT_CONFIG,
      ...form,
      url: String(form.url || '').trim(),
      org: String(form.org || '').trim(),
      bucket: String(form.bucket || 'system_metrics').trim(),
      token: String(form.token || '').trim(),
      lookback: String(form.lookback || '30d').trim(),
      refreshSec: Math.max(10, Number(form.refreshSec) || 30),
      grafanaUrl: String(form.grafanaUrl || '').trim(),
      grafanaSessionUid: String(form.grafanaSessionUid || 'ai-usage-tracking').trim(),
      grafanaFleetUid: String(form.grafanaFleetUid || 'ai-fleet-aggregate').trim(),
      openTarget: form.openTarget === 'external' ? 'external' : 'preview',
      warnThreshold: Math.max(0.01, Number(form.warnThreshold) || 10),
      showZeroPills: Boolean(form.showZeroPills)
    }
    await ctx.storage.set('config', next)
    setDirty(false)
    queryClient.setQueryData([ID, 'config'], next)
    queryClient.invalidateQueries({ queryKey: [ID] })
    host.notify({ kind: 'info', message: t('saved') })
  }

  const resetDefaults = async () => {
    await ctx.storage.set('config', DEFAULT_CONFIG)
    setForm(DEFAULT_CONFIG)
    setDirty(false)
    queryClient.setQueryData([ID, 'config'], DEFAULT_CONFIG)
    queryClient.invalidateQueries({ queryKey: [ID] })
    host.notify({ kind: 'info', message: t('restored') })
  }

  const refreshNow = () => {
    haptic('tap')
    refetch()
    refetchFleet()
  }

  const fleetGrafanaUrl = buildGrafanaFleetUrl(cfg)

  const fieldRow = (label, key, { type = 'text', placeholder = '' } = {}) =>
    jsxs('label', {
      className: 'flex flex-col gap-1',
      children: [
        jsx('span', { className: 'text-xs text-(--ui-text-secondary)', children: label }),
        jsx('input', {
          type,
          value: form[key] ?? '',
          onChange: setField(key),
          placeholder,
          spellCheck: false,
          className:
            'rounded border border-(--ui-stroke-secondary) bg-transparent px-2.5 py-1.5 font-mono text-xs text-(--foreground) outline-none focus:border-(--ui-accent)'
        })
      ]
    })

  return jsxs('div', {
    className: 'flex h-full w-full flex-col overflow-y-auto p-6',
    children: [
      jsxs('div', {
        className: 'mx-auto flex w-full max-w-2xl flex-col gap-6',
        children: [
          // Header
          jsxs('div', {
            className: 'flex items-center justify-between border-b border-(--ui-stroke-secondary) pb-3',
            children: [
              jsxs('div', {
                className: 'flex items-center gap-2',
                children: [
                  jsx(Codicon, { name: 'pulse', size: 16, style: { color: 'var(--ui-green, #4ade80)' } }),
                  jsx('h1', { className: 'text-base font-semibold text-(--foreground)', children: t('pageTitle') })
                ]
              }),
              jsxs('div', {
                className: 'flex items-center gap-2',
                children: [
                  fleetGrafanaUrl &&
                    jsxs('button', {
                      type: 'button',
                      onClick: (e) => {
                        haptic('tap')
                        openGrafanaUrl(cfg, fleetGrafanaUrl, 'Fleet Spend · Grafana', Boolean(e.ctrlKey || e.metaKey))
                      },
                      className:
                        'inline-flex items-center gap-1.5 rounded border border-(--ui-stroke-secondary) px-2.5 py-1 text-xs text-(--foreground) transition-colors hover:bg-(--chrome-action-hover)',
                      children: [
                        jsx(Codicon, { name: 'graph', size: 12 }),
                        t('openFleetGrafana')
                      ]
                    }),
                  jsxs('button', {
                    type: 'button',
                    onClick: refreshNow,
                    className:
                      'inline-flex items-center gap-1.5 rounded border border-(--ui-stroke-secondary) px-2.5 py-1 text-xs text-(--foreground) transition-colors hover:bg-(--chrome-action-hover)',
                    children: [
                      jsx(Codicon, { name: 'refresh', size: 12, spinning: isFetching }),
                      t('refresh')
                    ]
                  })
                ]
              })
            ]
          }),

          // Live status banner
          jsxs('div', {
            className:
              'flex flex-wrap items-center justify-between gap-2 rounded border border-(--ui-stroke-secondary) bg-(--ui-bg-card) px-4 py-3 text-xs',
            children: [
              !cfg?.url
                ? jsx('span', { className: 'text-(--ui-text-secondary)', children: t('notConfigured') })
                : error
                  ? jsx('span', { className: 'text-(--ui-red, #ef4444)', children: `${t('connError')}: ${error.message}` })
                  : jsxs('span', {
                      className: 'text-(--ui-text-secondary)',
                      children: [
                        jsx('span', { style: { color: 'var(--ui-green, #4ade80)' }, children: '● ' }),
                        t('connectedSummary', costMap ? costMap.size : 0, cfg?.lookback || '30d')
                      ]
                    }),
              fleet &&
                jsxs('span', {
                  className: 'font-mono font-semibold tabular-nums',
                  style: { color: 'var(--ui-green, #4ade80)' },
                  children: [`24h Fleet: ${formatUsdDetailed(fleet.total)}`]
                })
            ]
          }),

          // Fleet 24h breakdown by agent
          fleet &&
            fleet.byAgent.length > 0 &&
            jsxs('div', {
              className: 'flex flex-col gap-2',
              children: [
                jsx('h2', {
                  className: 'text-xs font-semibold uppercase tracking-wide text-(--ui-text-tertiary)',
                  children: t('fleet24hTitle')
                }),
                jsx('div', {
                  className: 'grid grid-cols-2 gap-2 sm:grid-cols-3',
                  children: fleet.byAgent.map((row) =>
                    jsxs(
                      'div',
                      {
                        className:
                          'flex items-center justify-between rounded border border-(--ui-stroke-secondary) bg-(--ui-bg-card) px-3 py-2 text-xs',
                        children: [
                          jsx('span', { className: 'truncate text-(--foreground)', children: row.agent }),
                          jsx('span', {
                            className: 'font-mono tabular-nums',
                            style: { color: 'var(--ui-green, #4ade80)' },
                            children: formatUsdDetailed(row.cost)
                          })
                        ]
                      },
                      row.agent
                    )
                  )
                })
              ]
            }),

          // InfluxDB configuration form
          jsxs('div', {
            className: 'flex flex-col gap-3',
            children: [
              jsx('h2', {
                className: 'text-xs font-semibold uppercase tracking-wide text-(--ui-text-tertiary)',
                children: t('configTitle')
              }),
              fieldRow(t('urlLabel'), 'url', { placeholder: 'http://localhost:8086' }),
              jsxs('div', {
                className: 'grid grid-cols-2 gap-3',
                children: [
                  fieldRow(t('orgLabel'), 'org', { placeholder: 'my-org' }),
                  fieldRow(t('bucketLabel'), 'bucket', { placeholder: 'system_metrics' })
                ]
              }),
              fieldRow(t('tokenLabel'), 'token', { type: 'password', placeholder: 'InfluxDB API read token' }),
              jsxs('div', {
                className: 'grid grid-cols-2 gap-3',
                children: [
                  fieldRow(t('lookbackLabel'), 'lookback', { placeholder: '30d' }),
                  fieldRow(t('refreshLabel'), 'refreshSec', { placeholder: '30' })
                ]
              })
            ]
          }),

          // Grafana drill-down & Pill display settings
          jsxs('div', {
            className: 'flex flex-col gap-3',
            children: [
              jsx('h2', {
                className: 'text-xs font-semibold uppercase tracking-wide text-(--ui-text-tertiary)',
                children: t('grafanaTitle')
              }),
              fieldRow(t('grafanaUrlLabel'), 'grafanaUrl', { placeholder: 'http://localhost:3000' }),
              jsxs('div', {
                className: 'grid grid-cols-2 gap-3',
                children: [
                  fieldRow(t('sessionUidLabel'), 'grafanaSessionUid', { placeholder: 'ai-usage-tracking' }),
                  fieldRow(t('fleetUidLabel'), 'grafanaFleetUid', { placeholder: 'ai-fleet-aggregate' })
                ]
              }),
              jsxs('div', {
                className: 'grid grid-cols-2 gap-3',
                children: [
                  jsxs('label', {
                    className: 'flex flex-col gap-1',
                    children: [
                      jsx('span', { className: 'text-xs text-(--ui-text-secondary)', children: t('openTargetLabel') }),
                      jsxs('select', {
                        value: form.openTarget || 'preview',
                        onChange: setField('openTarget'),
                        className:
                          'rounded border border-(--ui-stroke-secondary) bg-transparent px-2.5 py-1.5 text-xs text-(--foreground) outline-none focus:border-(--ui-accent)',
                        children: [
                          jsx('option', { value: 'preview', children: t('openInPreview') }),
                          jsx('option', { value: 'external', children: t('openInBrowser') })
                        ]
                      })
                    ]
                  }),
                  fieldRow(t('warnThresholdLabel'), 'warnThreshold', { placeholder: '10' })
                ]
              }),
              jsxs('label', {
                className: 'flex items-center gap-2 text-xs text-(--ui-text-secondary)',
                children: [
                  jsx('input', {
                    type: 'checkbox',
                    checked: Boolean(form.showZeroPills),
                    onChange: setField('showZeroPills')
                  }),
                  t('showZeroPillsLabel')
                ]
              }),
              jsxs('div', {
                className: 'flex items-center gap-2 pt-2',
                children: [
                  jsx('button', {
                    type: 'button',
                    onClick: save,
                    className:
                      'rounded border border-(--ui-accent) px-3 py-1.5 text-xs font-medium text-(--foreground) transition-colors hover:bg-(--chrome-action-hover)',
                    children: t('save')
                  }),
                  jsx('button', {
                    type: 'button',
                    onClick: resetDefaults,
                    className:
                      'rounded border border-(--ui-stroke-secondary) px-3 py-1.5 text-xs text-(--ui-text-secondary) transition-colors hover:bg-(--chrome-action-hover)',
                    children: t('restore')
                  })
                ]
              })
            ]
          })
        ]
      })
    ]
  })
}

export default {
  id: ID,
  name: 'Session Cost Display',
  register(ctx) {
    ctx.i18n.register({
      en: {
        pageTitle: 'Session Cost Display',
        fleet24hTitle: 'Fleet Spend — Last 24h',
        configTitle: 'InfluxDB Source',
        grafanaTitle: 'Grafana Drill-Down & Pill Style',
        urlLabel: 'InfluxDB URL',
        orgLabel: 'Organization',
        bucketLabel: 'Bucket',
        tokenLabel: 'API Token',
        lookbackLabel: 'Sidebar Lookback Window (e.g. 30d, 90d)',
        refreshLabel: 'Refresh Interval (seconds)',
        grafanaUrlLabel: 'Grafana Base URL (with subpath if proxied)',
        sessionUidLabel: 'Session Dashboard UID',
        fleetUidLabel: 'Fleet Aggregate Dashboard UID',
        openTargetLabel: 'Pill Click Opens In',
        openInPreview: 'Desktop Preview Pane',
        openInBrowser: 'External Browser',
        warnThresholdLabel: 'Amber Highlight Threshold (USD)',
        showZeroPillsLabel: 'Show muted $0.00 pills on unpriced rows (keeps titles aligned)',
        openFleetGrafana: 'Fleet Grafana',
        save: 'Save & Reconnect',
        restore: 'Restore Defaults',
        refresh: 'Refresh',
        saved: 'Cost display settings saved.',
        restored: 'Default settings restored.',
        notConfigured: 'Enter your InfluxDB URL, org, and token below to enable live cost pills.',
        connError: 'InfluxDB error',
        connectedSummary: (n, win) => `${n} sessions priced (last ${win})`,
        chipSetup: 'cost setup',
        chipSetupTip: 'Click to configure InfluxDB & Grafana',
        chipOffline: 'cost offline',
        chipLoading: '$…',
        chipErrorTip: 'Could not reach InfluxDB — click to configure',
        chipClickHint: 'Click for fleet breakdown & settings'
      }
    })

    // 1. Inline clickable cost pill before every session title in the Chats sidebar
    ctx.register({
      id: 'row-cost-badge',
      area: SESSION_ROW_AREAS.leading,
      order: 10,
      data: {
        render: ({ sessionId }) => jsx(SessionCostPill, { ctx, sessionId })
      }
    })

    // 2. Status bar chip: active session settled cost + 24h fleet total
    ctx.register({
      id: 'status-cost-chip',
      area: 'statusBar.right',
      order: 120,
      render: () => jsx(CostStatusChip, { ctx })
    })

    // 3. Config + 24h fleet breakdown route
    ctx.register({
      id: 'settings-page',
      area: ROUTES_AREA,
      data: { path: ROUTE },
      render: () => jsx(CostSettingsPage, { ctx })
    })

    // 4. Command palette shortcut
    ctx.register({
      id: 'palette-open',
      area: PALETTE_AREA,
      data: {
        id: 'session-cost-display.open',
        label: 'Session Cost Display: fleet spend, InfluxDB & Grafana settings',
        keywords: ['cost', 'influxdb', 'grafana', 'spend', 'billing', 'fleet', 'price'],
        run: () => host.navigate(ROUTE)
      }
    })
  }
}
