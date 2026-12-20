/**
 * Session Cost Display (Plugin #1) — Pure UI, zero external dependencies.
 *
 * Works out-of-the-box on any Hermes Desktop install (single-machine or
 * multi-machine) with no InfluxDB, Grafana, or external collector required:
 *   - Reads persisted session costs directly from Hermes (`actual_cost_usd` /
 *     `estimated_cost_usd`) across every connected agent via `host.agents()`
 *     and `host.listPersistedSessions()`, reconciling rotated lineage segments
 *     (`lineage_root_id`) so auto-compression never splits a session's total.
 *   - Overlays live streaming turn cost for the focused session from
 *     `host.state.focusedUsage`.
 *   - Renders compact tabular-nums pills (`$0.40`, `$10.56`, `$0.00`) in
 *     `SESSION_ROW_AREAS.leading`:
 *       · Green  = settled / actual cost
 *       · Slate  = local Hermes estimate (`~`)
 *       · Amber  = high spend (≥ configurable threshold)
 *       · Muted  = `$0.00` (optional, keeps titles aligned)
 *
 * Optional extension seam (`window.__hermesSessionCostBus`):
 *   Companion plugins (such as `influxdb-grafana-bridge`) can register an
 *   enricher to upgrade pills with external settled costs and make them
 *   clickable (e.g. opening Grafana inside Desktop's Preview Pane). Without a
 *   companion plugin, this plugin stays 100% standalone.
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
  refreshSec: 30,
  warnThreshold: 10,
  showZeroPills: true
}

/* ------------------------------------------------------------------ */
/* Extension bus for optional companion plugins (e.g. Influx/Grafana)  */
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

function useCostBusTick() {
  const [tick, setTick] = useState(0)
  useEffect(() => getCostBus().subscribe(() => setTick((n) => n + 1)), [])
  return tick
}

/* ------------------------------------------------------------------ */
/* Local cost reconciliation from Hermes state.db across all agents    */
/* ------------------------------------------------------------------ */
function stripSessionPrefix(sessionId) {
  if (!sessionId) return ''
  const colon = sessionId.lastIndexOf(':')
  if (colon !== -1) return sessionId.slice(colon + 1)
  const slash = sessionId.lastIndexOf('/')
  if (slash !== -1) return sessionId.slice(slash + 1)
  return sessionId
}

function num(v) {
  const n = Number(v)
  return Number.isFinite(n) && n > 0 ? n : 0
}

async function fetchLocalSessionCosts() {
  const map = new Map()
  const addRow = (sid, actual, estimated) => {
    if (!sid) return
    const prev = map.get(sid) || { actual: 0, estimated: 0, segments: 0 }
    prev.actual += actual
    prev.estimated += estimated
    prev.segments += 1
    map.set(sid, prev)
  }

  const targets = []
  try {
    const roster = await host.agents()
    const agents = Array.isArray(roster?.agents) ? roster.agents : Array.isArray(roster) ? roster : []
    const seen = new Set()
    for (const a of agents) {
      const profile = String(a?.profile || a?.name || 'default').trim() || 'default'
      const connectionId = a?.connectionId ? String(a.connectionId).trim() : ''
      const mode = a?.mode === 'remote' ? 'remote' : 'local'
      const key = `${connectionId}|${profile}`
      if (seen.has(key)) continue
      seen.add(key)
      targets.push({
        route: connectionId
          ? { connectionId, profile, targetProfile: profile, mode }
          : null,
        profile
      })
    }
  } catch {
    // Fallback to active profile only on older single-machine builds
  }

  if (targets.length === 0) {
    const activeProfile = String(host.state.profile?.get?.() || 'default').trim() || 'default'
    targets.push({ route: null, profile: activeProfile })
  }

  const results = await Promise.allSettled(
    targets.map((t) => host.listPersistedSessions(t.route, { profile: t.profile, limit: 500 }))
  )

  for (const r of results) {
    if (r.status !== 'fulfilled') continue
    const sessions = Array.isArray(r.value?.sessions)
      ? r.value.sessions
      : Array.isArray(r.value)
        ? r.value
        : []
    for (const s of sessions) {
      const sid = String(s?.id || '').trim()
      if (!sid) continue
      const actual = num(s.actual_cost_usd)
      const estimated = num(s.estimated_cost_usd)
      if (actual === 0 && estimated === 0) continue

      // Key by durable lineage root (what SESSION_ROW_AREAS passes) AND raw id
      const root = String(s.lineage_root_id || '').trim()
      if (root && root !== sid) {
        addRow(root, actual, estimated)
      }
      addRow(sid, actual, estimated)
    }
  }

  return map
}

function lookupLocalRecord(map, sessionId) {
  if (!map || !sessionId) return null
  if (map.has(sessionId)) return map.get(sessionId)
  const bare = stripSessionPrefix(sessionId)
  if (bare && bare !== sessionId && map.has(bare)) return map.get(bare)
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

/* ------------------------------------------------------------------ */
/* Shared config & query hooks                                         */
/* ------------------------------------------------------------------ */
function useDisplayConfig(ctx) {
  return useQuery({
    queryKey: [ID, 'config'],
    queryFn: async () => {
      const saved = await ctx.storage.get('config')
      return saved && typeof saved === 'object' ? { ...DEFAULT_CONFIG, ...saved } : DEFAULT_CONFIG
    },
    staleTime: Infinity
  })
}

function useLocalCostMap(ctx) {
  const { data: cfg } = useDisplayConfig(ctx)
  const intervalMs = Math.max(10, Number(cfg?.refreshSec) || 30) * 1000
  return useQuery({
    queryKey: [ID, 'local-costs'],
    queryFn: fetchLocalSessionCosts,
    refetchInterval: intervalMs,
    staleTime: Math.max(5000, intervalMs / 2),
    retry: 1
  })
}

function resolveSessionCost(sessionId, localMap, focusedStoredId, focusedUsage) {
  // 1. Companion provider override (e.g. settled InfluxDB cost from Plugin #2)
  const providers = getCostBus().getProviders()
  for (const p of providers) {
    try {
      const ov = p.getOverride?.(sessionId)
      if (ov && Number.isFinite(ov.cost) && ov.cost > 0) {
        return {
          cost: ov.cost,
          settled: Boolean(ov.settled),
          calls: ov.calls ?? null,
          sourceLabel: ov.sourceLabel || 'Settled',
          onClick: p.onPillClick ? (e) => p.onPillClick(sessionId, ov, e) : null,
          clickHint: p.tooltipHint || null
        }
      }
    } catch {
      // Ignore faulty companion provider
    }
  }

  // 2. Local Hermes state.db reconciled record
  const rec = lookupLocalRecord(localMap, sessionId)
  let actual = rec ? rec.actual : 0
  let estimated = rec ? rec.estimated : 0

  // 3. Live streaming focused session cost (beats stale DB poll while mid-turn)
  const bare = stripSessionPrefix(sessionId)
  const focusedBare = stripSessionPrefix(focusedStoredId)
  if (focusedBare && bare === focusedBare && focusedUsage) {
    const live = num(focusedUsage.cost_usd)
    if (live > Math.max(actual, estimated)) {
      estimated = live
    }
  }

  if (actual > 0) {
    return {
      cost: actual,
      settled: true,
      calls: null,
      sourceLabel: 'Actual (local)',
      onClick: null,
      clickHint: null
    }
  }
  if (estimated > 0) {
    return {
      cost: estimated,
      settled: false,
      calls: null,
      sourceLabel: 'Estimated (local)',
      onClick: null,
      clickHint: null
    }
  }
  return {
    cost: 0,
    settled: false,
    calls: null,
    sourceLabel: 'No cost recorded',
    onClick: null,
    clickHint: null
  }
}

/* ------------------------------------------------------------------ */
/* 1. Session Row Leading Pill (`sessionRow.leading`)                  */
/* ------------------------------------------------------------------ */
function SessionCostPill({ ctx, sessionId }) {
  useCostBusTick()
  const { data: cfg } = useDisplayConfig(ctx)
  const { data: localMap } = useLocalCostMap(ctx)
  const focusedStoredId = useValue(host.state.focusedStoredSessionId)
  const focusedUsage = useValue(host.state.focusedUsage)

  const info = resolveSessionCost(sessionId, localMap, focusedStoredId, focusedUsage)
  const hasCost = info.cost > 0

  if (!hasCost && !cfg?.showZeroPills) return null

  const warnAt = Number(cfg?.warnThreshold) > 0 ? Number(cfg.warnThreshold) : 10
  const clickable = Boolean(info.onClick && hasCost)

  const palette = !hasCost
    ? {
        color: 'var(--ui-text-quaternary)',
        borderColor: 'color-mix(in srgb, var(--ui-stroke-secondary) 65%, transparent)',
        backgroundColor: 'transparent'
      }
    : info.cost >= warnAt
      ? {
          color: 'var(--ui-orange, #f59e0b)',
          borderColor: 'color-mix(in srgb, var(--ui-orange, #f59e0b) 40%, transparent)',
          backgroundColor: 'color-mix(in srgb, var(--ui-orange, #f59e0b) 12%, transparent)'
        }
      : info.settled
        ? {
            color: 'var(--ui-green, #4ade80)',
            borderColor: 'color-mix(in srgb, var(--ui-green, #4ade80) 38%, transparent)',
            backgroundColor: 'color-mix(in srgb, var(--ui-green, #4ade80) 11%, transparent)'
          }
        : {
            color: 'var(--ui-text-secondary)',
            borderColor: 'color-mix(in srgb, var(--ui-stroke-secondary) 85%, transparent)',
            backgroundColor: 'color-mix(in srgb, var(--ui-bg-card) 70%, transparent)'
          }

  const tipParts = [
    hasCost
      ? `${info.sourceLabel}: ${info.settled ? '' : '~'}${formatUsdDetailed(info.cost)}${
          info.calls ? ` (${info.calls} API ${info.calls === 1 ? 'call' : 'calls'})` : ''
        }`
      : 'No cost recorded for this session yet',
    clickable && info.clickHint ? info.clickHint : null
  ].filter(Boolean)

  const handleClick = (e) => {
    if (!clickable) return
    e.stopPropagation()
    e.preventDefault()
    haptic('tap')
    info.onClick(e)
  }

  const pillStyle = {
    ...palette,
    paddingTop: '4px',
    paddingBottom: '1px',
    lineHeight: 1
  }

  return jsx(Tip, {
    label: tipParts.join(' · '),
    children: jsx('button', {
      type: 'button',
      onClick: handleClick,
      disabled: !clickable,
      className: cn(
        'inline-flex min-w-[52px] shrink-0 items-center justify-end rounded-full border px-1.5',
        'font-mono text-[0.6875rem] tabular-nums transition-all',
        clickable ? 'cursor-pointer hover:brightness-125 active:scale-[0.97]' : 'cursor-default',
        !hasCost && 'opacity-55'
      ),
      style: pillStyle,
      'aria-label': tipParts.join(' · '),
      children: formatUsd(info.cost)
    })
  })
}

/* ------------------------------------------------------------------ */
/* 2. Status Bar Chip (`statusBar.right`)                              */
/* ------------------------------------------------------------------ */
function CostStatusChip({ ctx }) {
  useCostBusTick()
  const t = usePluginI18n(ID)
  const focusedStoredId = useValue(host.state.focusedStoredSessionId)
  const focusedUsage = useValue(host.state.focusedUsage)
  const { data: localMap } = useLocalCostMap(ctx)

  const info = resolveSessionCost(focusedStoredId, localMap, focusedStoredId, focusedUsage)
  const label = info.cost > 0 ? `${info.settled ? '' : '~'}${formatUsd(info.cost)}` : '$0.00'

  return jsx(Tip, {
    label: `${info.sourceLabel}: ${formatUsdDetailed(info.cost)} · ${t('chipClickHint')}`,
    children: jsx('button', {
      type: 'button',
      className: cn(
        'inline-flex h-full items-center gap-1 px-1.5 font-mono text-[0.6875rem] tabular-nums transition-colors',
        'hover:bg-(--chrome-action-hover)',
        info.settled && info.cost > 0 ? '' : 'text-(--ui-text-secondary)'
      ),
      style: info.settled && info.cost > 0 ? { color: 'var(--ui-green, #4ade80)' } : undefined,
      onClick: () => {
        haptic('tap')
        host.navigate(ROUTE)
      },
      children: [
        jsx(Codicon, { name: 'credit-card', size: 11 }, 'icon'),
        jsx('span', { children: label }, 'lbl')
      ]
    })
  })
}

/* ------------------------------------------------------------------ */
/* 3. Display Preferences Page (`/session-costs`)                      */
/* ------------------------------------------------------------------ */
function CostSettingsPage({ ctx }) {
  useCostBusTick()
  const t = usePluginI18n(ID)
  const { data: cfg } = useDisplayConfig(ctx)
  const { data: localMap, isFetching, refetch } = useLocalCostMap(ctx)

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
      refreshSec: Math.max(10, Number(form.refreshSec) || 30),
      warnThreshold: Math.max(0.01, Number(form.warnThreshold) || 10),
      showZeroPills: Boolean(form.showZeroPills)
    }
    await ctx.storage.set('config', next)
    setDirty(false)
    queryClient.setQueryData([ID, 'config'], next)
    queryClient.invalidateQueries({ queryKey: [ID] })
    host.notify({ kind: 'info', message: t('saved') })
  }

  const providers = getCostBus().getProviders()

  return jsxs('div', {
    className: 'flex h-full w-full flex-col overflow-y-auto p-6',
    children: [
      jsxs('div', {
        className: 'mx-auto flex w-full max-w-xl flex-col gap-6',
        children: [
          jsxs('div', {
            className: 'flex items-center justify-between border-b border-(--ui-stroke-secondary) pb-3',
            children: [
              jsxs('div', {
                className: 'flex items-center gap-2',
                children: [
                  jsx(Codicon, { name: 'credit-card', size: 16, style: { color: 'var(--ui-green, #4ade80)' } }),
                  jsx('h1', { className: 'text-base font-semibold text-(--foreground)', children: t('pageTitle') })
                ]
              }),
              jsxs('button', {
                type: 'button',
                onClick: () => {
                  haptic('tap')
                  refetch()
                },
                className:
                  'inline-flex items-center gap-1.5 rounded border border-(--ui-stroke-secondary) px-2.5 py-1 text-xs text-(--foreground) transition-colors hover:bg-(--chrome-action-hover)',
                children: [
                  jsx(Codicon, { name: 'refresh', size: 12, spinning: isFetching }),
                  t('refresh')
                ]
              })
            ]
          }),

          jsxs('div', {
            className:
              'flex flex-col gap-1.5 rounded border border-(--ui-stroke-secondary) bg-(--ui-bg-card) px-4 py-3 text-xs text-(--ui-text-secondary)',
            children: [
              jsx('div', {
                children: t('localSummary', localMap ? localMap.size : 0)
              }),
              jsx('div', {
                children:
                  providers.length > 0
                    ? t('providerActive', providers.map((p) => p.label || p.id || 'telemetry').join(', '))
                    : t('providerNone')
              })
            ]
          }),

          jsxs('div', {
            className: 'flex flex-col gap-3',
            children: [
              jsxs('div', {
                className: 'grid grid-cols-2 gap-3',
                children: [
                  jsxs('label', {
                    className: 'flex flex-col gap-1',
                    children: [
                      jsx('span', { className: 'text-xs text-(--ui-text-secondary)', children: t('warnLabel') }),
                      jsx('input', {
                        type: 'number',
                        step: '0.5',
                        value: form.warnThreshold ?? 10,
                        onChange: setField('warnThreshold'),
                        className:
                          'rounded border border-(--ui-stroke-secondary) bg-transparent px-2.5 py-1.5 font-mono text-xs text-(--foreground) outline-none focus:border-(--ui-accent)'
                      })
                    ]
                  }),
                  jsxs('label', {
                    className: 'flex flex-col gap-1',
                    children: [
                      jsx('span', { className: 'text-xs text-(--ui-text-secondary)', children: t('refreshLabel') }),
                      jsx('input', {
                        type: 'number',
                        value: form.refreshSec ?? 30,
                        onChange: setField('refreshSec'),
                        className:
                          'rounded border border-(--ui-stroke-secondary) bg-transparent px-2.5 py-1.5 font-mono text-xs text-(--foreground) outline-none focus:border-(--ui-accent)'
                      })
                    ]
                  })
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
                  t('showZeroLabel')
                ]
              }),
              jsx('div', {
                className: 'pt-1',
                children: jsx('button', {
                  type: 'button',
                  onClick: save,
                  className:
                    'rounded border border-(--ui-accent) px-3 py-1.5 text-xs font-medium text-(--foreground) transition-colors hover:bg-(--chrome-action-hover)',
                  children: t('save')
                })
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
        refresh: 'Refresh',
        save: 'Save Preferences',
        saved: 'Display preferences saved.',
        warnLabel: 'Amber Highlight Threshold (USD)',
        refreshLabel: 'Local Poll Interval (seconds)',
        showZeroLabel: 'Show muted $0.00 pills on unpriced rows (keeps titles aligned)',
        localSummary: (n) => `Local Hermes state.db: ${n} priced session records across connected agents.`,
        providerActive: (names) => `Telemetry enricher connected: ${names} (settled costs & pill click enabled).`,
        providerNone:
          'Standalone mode — using local Hermes session costs only. Install influxdb-grafana-bridge for InfluxDB settled totals & Grafana drill-down.',
        chipClickHint: 'Click for display preferences'
      }
    })

    ctx.register({
      id: 'row-cost-badge',
      area: SESSION_ROW_AREAS.leading,
      order: 10,
      data: {
        render: ({ sessionId }) => jsx(SessionCostPill, { ctx, sessionId })
      }
    })

    ctx.register({
      id: 'status-cost-chip',
      area: 'statusBar.right',
      order: 120,
      render: () => jsx(CostStatusChip, { ctx })
    })

    ctx.register({
      id: 'settings-page',
      area: ROUTES_AREA,
      data: { path: ROUTE },
      render: () => jsx(CostSettingsPage, { ctx })
    })

    if (typeof ctx.registerSettingsPage === 'function') {
      ctx.registerSettingsPage({
        id: 'preferences',
        title: 'Session Cost Display',
        icon: 'credit-card',
        order: 20,
        render: () => jsx(CostSettingsPage, { ctx })
      })
    }

    ctx.register({
      id: 'palette-open',
      area: PALETTE_AREA,
      data: {
        id: 'session-cost-display.open',
        label: 'Session Cost Display: pill preferences',
        keywords: ['cost', 'spend', 'billing', 'price', 'pill'],
        run: () => host.navigate(ROUTE)
      }
    })
  }
}
