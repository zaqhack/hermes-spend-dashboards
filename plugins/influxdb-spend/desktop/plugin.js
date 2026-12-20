/**
 * InfluxDB + Grafana Spend Bridge (Plugin #2 — Desktop Companion).
 *
 * Pairs with `agent-plugins/influxdb-cost-collector` (ships per-call costs to
 * InfluxDB v2) and `desktop-plugins/session-cost-display` (Plugin #1 UI pills):
 *
 *   1. Queries InfluxDB v2 in a single batched Flux reduce() query for settled
 *      per-session spend, API call count, and exact first/last call timestamps.
 *   2. Registers on `window.__hermesSessionCostBus` so Plugin #1's sidebar pills
 *      automatically upgrade to green settled totals and become clickable:
 *      clicking any pill opens that session's time-bounded Grafana dashboard
 *      (`from=first-5m&to=last+5m`, uid-only `/d/<uid>`) right inside Hermes
 *      Desktop's Preview Pane (Ctrl/Cmd-click for external browser).
 *   3. Adds a 24h Fleet Spend status-bar chip + `/influxdb-grafana` page with
 *      per-agent 24h breakdown, Fleet Grafana launcher, and InfluxDB/Grafana
 *      settings persisted in `ctx.storage`.
 */
import {
  Codicon,
  PALETTE_AREA,
  ROUTES_AREA,
  Tip,
  cn,
  haptic,
  host,
  openExternalLink,
  openPreview,
  queryClient,
  usePluginI18n,
  useQuery
} from '@hermes/plugin-sdk'
import { jsx, jsxs } from 'react/jsx-runtime'
import { useEffect, useState } from 'react'

const ID = 'influxdb-grafana-bridge'
const ROUTE = '/influxdb-grafana'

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
  openTarget: 'preview' // 'preview' | 'external'
}

/* ------------------------------------------------------------------ */
/* Shared extension bus (works regardless of plugin load order)        */
/* ------------------------------------------------------------------ */
function getCostBus() {
  const g = globalThis
  if (!g.__hermesSessionCostBus) {
    const listeners = new Set()
    const providers = new Map()
    g.__hermesSessionCostBus = {
      register(providerId, provider) {
        providers.set(providerId, provider)
        for (const fn of listeners) fn()
        return () => {
          providers.delete(providerId)
          for (const fn of listeners) fn()
        }
      },
      notify() {
        for (const fn of listeners) fn()
      },
      subscribe(fn) {
        listeners.add(fn)
        return () => listeners.delete(fn)
      },
      getProviders() {
        return Array.from(providers.values())
      }
    }
  }
  return g.__hermesSessionCostBus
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

function sanitizeFluxString(v, fallback) {
  const s = String(v || fallback || '').replace(/[^a-zA-Z0-9_.-]/g, '')
  return s || fallback
}

function parseIsoMs(s) {
  if (!s) return null
  const ms = Date.parse(s)
  return Number.isFinite(ms) && ms > 0 ? ms : null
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

async function fetchSessionCosts(cfg) {
  const bucket = sanitizeFluxString(cfg.bucket, 'system_metrics')
  const lookback = sanitizeFluxString(cfg.lookback, '30d')
  const measurement = sanitizeFluxString(cfg.measurement, 'llm_api_call')
  const field = sanitizeFluxString(cfg.field, 'cost_usd')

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
/* Helpers: Grafana deep links + formatting                            */
/* ------------------------------------------------------------------ */
function stripSessionPrefix(sessionId) {
  if (!sessionId) return ''
  const colon = sessionId.lastIndexOf(':')
  if (colon !== -1) return sessionId.slice(colon + 1)
  const slash = sessionId.lastIndexOf('/')
  if (slash !== -1) return sessionId.slice(slash + 1)
  return sessionId
}

function lookupRecord(map, sessionId) {
  if (!map || !sessionId) return null
  if (map.has(sessionId)) return { sid: sessionId, ...map.get(sessionId) }
  const bare = stripSessionPrefix(sessionId)
  if (bare && bare !== sessionId && map.has(bare)) return { sid: bare, ...map.get(bare) }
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
  openPreview({ kind: 'url', url, label, source: ID })
}

/* ------------------------------------------------------------------ */
/* Shared query hooks + bridge state                                   */
/* ------------------------------------------------------------------ */
const bridgeState = {
  cfg: DEFAULT_CONFIG,
  costMap: null
}

function useBridgeConfig(ctx) {
  return useQuery({
    queryKey: [ID, 'config'],
    queryFn: async () => {
      const saved = await ctx.storage.get('config')
      return saved && typeof saved === 'object' ? { ...DEFAULT_CONFIG, ...saved } : DEFAULT_CONFIG
    },
    staleTime: Infinity
  })
}

function useInfluxSessionCosts(ctx) {
  const { data: cfg } = useBridgeConfig(ctx)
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
  const { data: cfg } = useBridgeConfig(ctx)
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
/* 1. Status Bar Chip (also keeps the Plugin #1 bus synced)            */
/* ------------------------------------------------------------------ */
function FleetSpendChip({ ctx }) {
  const t = usePluginI18n(ID)
  const { data: cfg } = useBridgeConfig(ctx)
  const { data: costMap, isError } = useInfluxSessionCosts(ctx)
  const { data: fleet } = useFleet24h(ctx)

  useEffect(() => {
    bridgeState.cfg = cfg || DEFAULT_CONFIG
    bridgeState.costMap = costMap || null
    getCostBus().notify()
  }, [cfg, costMap])

  const configured = Boolean(cfg?.url && cfg?.org && cfg?.bucket)
  const label = !configured
    ? t('chipSetup')
    : isError
      ? t('chipOffline')
      : fleet
        ? `24h ${formatUsd(fleet.total)}`
        : t('chipLoading')

  const tip = !configured
    ? t('chipSetupTip')
    : isError
      ? t('chipErrorTip')
      : [
          fleet ? `Fleet 24h: ${formatUsdDetailed(fleet.total)}` : null,
          costMap ? `${costMap.size} sessions settled in InfluxDB` : null,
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
        !configured || isError ? 'text-(--ui-text-quaternary)' : ''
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
/* 2. Fleet Breakdown & InfluxDB/Grafana Config Page                   */
/* ------------------------------------------------------------------ */
function InfluxGrafanaPage({ ctx }) {
  const t = usePluginI18n(ID)
  const { data: cfg } = useBridgeConfig(ctx)
  const { data: costMap, isFetching, error, refetch } = useInfluxSessionCosts(ctx)
  const { data: fleet, refetch: refetchFleet } = useFleet24h(ctx)

  const [form, setForm] = useState(DEFAULT_CONFIG)
  const [dirty, setDirty] = useState(false)

  useEffect(() => {
    if (cfg && !dirty) setForm(cfg)
  }, [cfg, dirty])

  const setField = (k) => (e) => {
    setDirty(true)
    setForm((f) => ({ ...f, [k]: e.target.value }))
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
      openTarget: form.openTarget === 'external' ? 'external' : 'preview'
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
                    onClick: () => {
                      haptic('tap')
                      refetch()
                      refetchFleet()
                    },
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
  name: 'InfluxDB & Grafana Spend Bridge',
  register(ctx) {
    ctx.i18n.register({
      en: {
        pageTitle: 'InfluxDB & Grafana Spend Telemetry',
        fleet24hTitle: 'Fleet Spend — Last 24h',
        configTitle: 'InfluxDB Source',
        grafanaTitle: 'Grafana Drill-Down',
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
        openFleetGrafana: 'Fleet Grafana',
        save: 'Save & Reconnect',
        restore: 'Restore Defaults',
        refresh: 'Refresh',
        saved: 'InfluxDB & Grafana settings saved.',
        restored: 'Default settings restored.',
        notConfigured: 'Enter your InfluxDB URL, org, and token below to enrich session pills with settled costs.',
        connError: 'InfluxDB error',
        connectedSummary: (n, win) => `${n} sessions settled in InfluxDB (last ${win})`,
        chipSetup: 'influx setup',
        chipSetupTip: 'Click to configure InfluxDB & Grafana',
        chipOffline: 'influx offline',
        chipLoading: '24h $…',
        chipErrorTip: 'Could not reach InfluxDB — click to configure',
        chipClickHint: 'Click for 24h fleet breakdown & Grafana settings'
      }
    })

    // Register as an enricher on Plugin #1's extension bus
    getCostBus().register(ID, {
      id: ID,
      label: 'InfluxDB + Grafana',
      tooltipHint: 'Click for Grafana · Ctrl+Click for browser',
      getOverride(sessionId) {
        const rec = lookupRecord(bridgeState.costMap, sessionId)
        if (!rec || rec.cost <= 0) return null
        return {
          cost: rec.cost,
          settled: true,
          calls: rec.calls,
          firstMs: rec.firstMs,
          lastMs: rec.lastMs,
          sid: rec.sid,
          sourceLabel: 'Settled (InfluxDB)'
        }
      },
      onPillClick(sessionId, rec, e) {
        const url = buildGrafanaSessionUrl(bridgeState.cfg, sessionId, rec)
        const forceExt = Boolean(e?.ctrlKey || e?.metaKey)
        openGrafanaUrl(bridgeState.cfg, url, `Cost · ${formatUsd(rec.cost)}`, forceExt)
      }
    })

    ctx.register({
      id: 'fleet-spend-chip',
      area: 'statusBar.right',
      order: 125,
      render: () => jsx(FleetSpendChip, { ctx })
    })

    ctx.register({
      id: 'settings-page',
      area: ROUTES_AREA,
      data: { path: ROUTE },
      render: () => jsx(InfluxGrafanaPage, { ctx })
    })

    if (typeof ctx.registerSettingsPage === 'function') {
      ctx.registerSettingsPage({
        id: 'telemetry',
        title: 'InfluxDB & Grafana Spend',
        icon: 'pulse',
        order: 25,
        render: () => jsx(InfluxGrafanaPage, { ctx })
      })
    }

    ctx.register({
      id: 'palette-open',
      area: PALETTE_AREA,
      data: {
        id: 'influxdb-grafana-bridge.open',
        label: 'InfluxDB & Grafana: fleet spend & drill-down settings',
        keywords: ['influxdb', 'grafana', 'fleet', 'spend', 'telemetry'],
        run: () => host.navigate(ROUTE)
      }
    })
  }
}
