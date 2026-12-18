import { useCallback, useEffect, useState } from 'react'
import {
  AlertCircle,
  Boxes,
  CheckCircle2,
  CloudOff,
  Layers,
  Link2,
  Package,
  RefreshCw,
  ShoppingBag,
  Users,
} from 'lucide-react'
import { PageHeader } from '@/components/ui/page-header'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Badge } from '@/components/ui/badge'
import { StatCard } from '@/components/ui/stat-card'
import { EmptyState } from '@/components/ui/empty-state'
import { shopifyApi } from '@/lib/api'
import { useAuth } from '@/auth/auth-context'
import { describeSyncResult } from '@/lib/syncResult'
import { formatIntervalSeconds } from '@/lib/shopifyAutoSync'
import type { ShopifyStatus, SyncLogEntry } from '@/types/shopify'
import { formatDateTime, formatNumber } from '@/lib/format'
import { cn } from '@/lib/utils'

const resourceLabel: Record<string, string> = {
  orders: 'Orders',
  products: 'Products',
  customers: 'Customers',
  inventory: 'Inventory',
  price: 'Price',
}

/**
 * Outcome of a Sync Now click. The server refuses a sync with
 * `{ ok: false, message }` (e.g. "A sync is already in progress") and no
 * results — that must be shown, not swallowed as a silent success.
 */
export function SyncNote({ note }: { note: { ok: boolean; message: string } | null }) {
  if (!note) return null
  return (
    <div
      className={cn(
        'rounded-lg border px-4 py-3 text-sm',
        note.ok
          ? 'border-success-100 bg-success-50 text-success-700'
          : 'border-amber-500/40 bg-amber-500/10 text-amber-900 dark:text-amber-200',
      )}
      role="status"
    >
      {note.message}
    </div>
  )
}

/**
 * The data half of the page, fed whatever `GET /shopify/status` returned.
 * Exported so tests can render it with a real (DB-backed) payload — server
 * rendering never runs effects, so the page itself can only show its loading
 * state.
 */
export function ShopifyStatusView({
  status,
  dbSyncInfo,
}: {
  status: ShopifyStatus
  dbSyncInfo?: Record<string, string> | null
}) {
  const queue = status.queue
  const queueActive = Boolean(queue && (queue.pending > 0 || queue.failed > 0))

  return (
    <>
      <div className="flex flex-wrap items-center gap-4 rounded-lg border bg-card px-4 py-3 text-sm">
        <Badge variant="success" dot>Connected</Badge>
        <span className="flex items-center gap-1.5 text-muted-foreground">
          <Link2 className="h-3.5 w-3.5" />
          <span className="font-medium text-foreground">{status.store}.myshopify.com</span>
        </span>
        {status.syncing ? <Badge variant="warning" dot>Syncing...</Badge> : null}
        {status.orderAutoSync ? (
          <span
            className={cn(
              'rounded-full border px-2 py-0.5 text-[11px] font-medium',
              status.orderAutoSync.enabled
                ? 'border-success-100 bg-success-50 text-success-700'
                : 'border-warning-100 bg-warning-50 text-warning-700',
            )}
            title="Background order poll (webhooks are the instant path)"
          >
            {status.orderAutoSync.enabled
              ? `Order auto-sync: every ${formatIntervalSeconds(status.orderAutoSync.intervalSeconds)}`
              : `Order auto-sync: off${status.orderAutoSync.hardOffByEnv ? ' (ORDER_AUTO_SYNC_INTERVAL_SECONDS=0)' : ''}`}
          </span>
        ) : null}
        {queueActive && queue ? (
          <span
            className={cn(
              'rounded-full border px-2 py-0.5 text-[11px] font-medium',
              queue.failed > 0
                ? 'border-red-200 bg-red-50 text-red-700 dark:border-red-500/30 dark:bg-red-500/10 dark:text-red-400'
                : 'border-warning-100 bg-warning-50 text-warning-700',
            )}
            title="Outbound Shopify push queue (durable, retried by the worker)"
          >
            {queue.pending > 0 ? `${formatNumber(queue.pending)} queued` : null}
            {queue.pending > 0 && queue.failed > 0 ? ' · ' : null}
            {queue.failed > 0 ? `${formatNumber(queue.failed)} failed` : null}
          </span>
        ) : null}
        {status.lastError ? (
          <span className="ml-auto flex items-center gap-1.5 text-xs text-red-600 dark:text-red-400">
            <AlertCircle className="h-3.5 w-3.5" /> {status.lastError}
          </span>
        ) : null}
      </div>

      <div className="grid grid-cols-2 gap-3 sm:gap-4 sm:grid-cols-3 lg:grid-cols-5">
        <StatCard icon={ShoppingBag} title="Orders Synced" value={formatNumber(status.totals.orders)} accent="teal" support={lastSyncLabel(status.lastSync.orders)} />
        <StatCard icon={Package} title="Products Synced" value={formatNumber(status.totals.products)} accent="blue" support={lastSyncLabel(status.lastSync.products)} />
        <StatCard icon={Layers} title="Variants Synced" value={formatNumber(status.totals.variants ?? 0)} accent="champagne" support={lastSyncLabel(status.lastSync.products)} />
        <StatCard icon={Users} title="Customers Synced" value={formatNumber(status.totals.customers)} accent="green" support={lastSyncLabel(status.lastSync.customers)} />
        <StatCard icon={Boxes} title="Inventory Lines" value={formatNumber(status.totals.inventory)} accent="orange" support={lastSyncLabel(status.lastSync.inventory)} />
      </div>

      {dbSyncInfo ? (
        <div className="rounded-lg border bg-muted/30 px-4 py-3 text-xs text-muted-foreground">
          <p className="font-medium text-foreground">Saved to local database</p>
          <div className="mt-1.5 flex flex-wrap gap-x-4 gap-y-1">
            {Object.entries(dbSyncInfo).map(([k, v]) => (
              <span key={k}>
                <span className="font-semibold capitalize">{k}</span>: {v}
              </span>
            ))}
          </div>
        </div>
      ) : null}

      <Card>
        <CardHeader>
          <CardTitle className="text-sm">Recent Sync Log</CardTitle>
        </CardHeader>
        <CardContent>
          {status.logs.length === 0 ? (
            <EmptyState
              icon={RefreshCw}
              title="No syncs yet"
              description="Click Sync Now to pull orders, products, customers and inventory from Shopify."
            />
          ) : (
            <div className="space-y-2">
              {status.logs.map((log) => (
                <SyncLogRow key={log.id} log={log} />
              ))}
            </div>
          )}
        </CardContent>
      </Card>
    </>
  )
}

export default function ShopifyDashboardPage() {
  const { hasPagePermission } = useAuth()
  // Sync Now POSTs /shopify/sync (a `create` action) — a view-only role must
  // not be offered a button that can only answer 403.
  const canSync = hasPagePermission('/shopify/dashboard', 'create')
  const [status, setStatus] = useState<ShopifyStatus | null>(null)
  const [loading, setLoading] = useState(true)
  const [syncing, setSyncing] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [dbSyncInfo, setDbSyncInfo] = useState<Record<string, string> | null>(null)
  const [syncNote, setSyncNote] = useState<{ ok: boolean; message: string } | null>(null)

  const load = useCallback(async () => {
    try {
      setError(null)
      const s = await shopifyApi.getStatus()
      setStatus(s)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not reach the backend server')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    // Defer: load() sets loading state synchronously (react/set-state-in-effect).
    queueMicrotask(load)
  }, [load])

  const handleSync = async () => {
    setSyncing(true)
    setError('')
    setDbSyncInfo(null)
    setSyncNote(null)
    try {
      const res = await shopifyApi.sync()
      // The server refuses a sync ("A sync is already in progress") with
      // { ok: false, message } and no results — reading the body directly
      // used to look like a silent success.
      setSyncNote(describeSyncResult(res))
      setDbSyncInfo(res.db ?? null)
      await load()
    } catch (e) {
      const message = e instanceof Error ? e.message : 'Sync failed'
      setSyncNote({ ok: false, message })
      setError(message)
    } finally {
      setSyncing(false)
    }
  }

  const subtitle = loading
    ? 'Checking the Shopify connection…'
    : status?.configured
      ? status.lastError
        ? `Connected to ${status.store}.myshopify.com — the last sync reported an error (see below).`
        : `Live connection to ${status.store}.myshopify.com via the Opal Line Node backend.`
      : 'Not connected — add your store credentials to connect this app to Shopify.'

  return (
    <div className="mx-auto w-full max-w-[1600px] space-y-5 px-5 py-5 sm:py-6 lg:px-7">
      <PageHeader
        title="Shopify Dashboard"
        subtitle={subtitle}
        actions={
          <>
            <Button variant="outline" size="sm" onClick={load} disabled={loading || syncing}>
              <RefreshCw className={cn('h-3.5 w-3.5', loading && 'animate-spin')} /> Refresh
            </Button>
            {canSync ? (
              <Button size="sm" onClick={handleSync} disabled={syncing || loading || !status?.configured}>
                <RefreshCw className={cn('h-4 w-4', syncing && 'animate-spin')} />
                {syncing ? 'Syncing...' : 'Sync Now'}
              </Button>
            ) : null}
          </>
        }
      />

      {syncNote ? <SyncNote note={syncNote} /> : null}

      {error ? (
        <Card className="border-red-200 bg-red-50/50 dark:border-red-500/30">
          <CardContent className="flex items-center gap-3 p-4 text-sm text-red-700">
            <AlertCircle className="h-4 w-4 shrink-0" />
            <p>{error}. Is the backend running? Start it with <code className="rounded bg-red-100 px-1.5 py-0.5 font-mono text-xs">npm run dev --prefix backend</code>.</p>
          </CardContent>
        </Card>
      ) : null}

      {!loading && status && !status.configured ? (
        <Card className="border-warning-100 bg-warning-50/50">
          <CardContent className="space-y-3 p-5">
            <div className="flex items-center gap-3">
              <div className="flex h-9 w-9 items-center justify-center rounded-md bg-warning-100 text-warning-700">
                <CloudOff className="h-4.5 w-4.5" />
              </div>
              <div>
                <p className="text-sm font-semibold text-foreground">Shopify is not connected yet</p>
                <p className="text-[13px] text-muted-foreground">Add your store credentials to connect this app to your Shopify store.</p>
              </div>
            </div>
            <ol className="list-decimal space-y-1 pl-5 text-[13px] text-muted-foreground">
              <li>In Shopify admin: <strong>Settings → Apps and sales channels → Develop apps → Create an app</strong></li>
              <li>Grant Admin API scopes: <code className="rounded bg-card px-1.5 py-0.5 font-mono text-xs">read_orders, read_products, read_inventory, read_customers</code></li>
              <li>Install the app and copy the <strong>Admin API access token</strong></li>
              <li>Copy <code className="rounded bg-card px-1.5 py-0.5 font-mono text-xs">backend/.env.example</code> to <code className="rounded bg-card px-1.5 py-0.5 font-mono text-xs">backend/.env</code>, fill in <code className="rounded bg-card px-1.5 py-0.5 font-mono text-xs">SHOPIFY_STORE_URL</code> and <code className="rounded bg-card px-1.5 py-0.5 font-mono text-xs">SHOPIFY_ACCESS_TOKEN</code>, restart the server, then click <strong>Sync Now</strong>.</li>
            </ol>
          </CardContent>
        </Card>
      ) : null}

      {!loading && status && status.configured ? <ShopifyStatusView status={status} dbSyncInfo={dbSyncInfo} /> : null}

      {loading ? (
        <div className="grid grid-cols-2 gap-3 sm:gap-4 sm:grid-cols-3 lg:grid-cols-5">
          {Array.from({ length: 5 }).map((_, i) => (
            <div key={i} className="h-28 animate-pulse rounded-lg border bg-card" />
          ))}
        </div>
      ) : null}
    </div>
  )
}

function lastSyncLabel(value: string | undefined) {
  return value ? `Last sync ${formatDateTime(value)}` : 'Not synced'
}

function SyncLogRow({ log }: { log: SyncLogEntry }) {
  const ok = log.status === 'success'
  const skipped = log.status === 'skipped'
  const label = resourceLabel[log.resource] ?? log.resource
  return (
    <div className="flex items-center gap-3 rounded-md border bg-muted/30 px-3 py-2.5">
      <div
        className={cn(
          'flex h-7 w-7 shrink-0 items-center justify-center rounded-md',
          ok ? 'bg-success-50 text-success-700' : skipped ? 'bg-warning-50 text-warning-700' : 'bg-red-50 text-red-600 dark:bg-red-500/10 dark:text-red-400',
        )}
      >
        {ok ? <CheckCircle2 className="h-3.5 w-3.5" /> : <AlertCircle className="h-3.5 w-3.5" />}
      </div>
      <div className="min-w-0 flex-1">
        <p className="text-[13px] font-medium text-foreground">
          {label}
          {log.count != null ? <span className="text-muted-foreground"> · {formatNumber(log.count)} records</span> : null}
          {log.action ? <span className="text-muted-foreground"> · {log.action}</span> : null}
        </p>
        {log.message ? (
          <p className={cn('truncate text-xs', skipped ? 'text-warning-700' : 'text-red-600 dark:text-red-400')}>{log.message}</p>
        ) : null}
      </div>
      <Badge variant={ok ? 'success' : skipped ? 'warning' : 'danger'}>
        {ok ? 'Success' : skipped ? 'Skipped' : 'Failed'}
      </Badge>
      <span className="shrink-0 text-[11px] text-muted-foreground">{formatDateTime(log.time)}</span>
    </div>
  )
}
