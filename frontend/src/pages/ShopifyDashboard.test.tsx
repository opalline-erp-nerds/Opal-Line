import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { renderToStaticMarkup } from 'react-dom/server'
import { ShoppingBag } from 'lucide-react'
import ShopifyDashboardPage, { FailedJobsPanel, ShopifyStatusView, SyncNote } from './ShopifyDashboard'
import { resourceLabel } from '@/lib/syncResult'
import { formatIntervalSeconds } from '@/lib/shopifyAutoSync'
import { ShopifySyncPage } from '@/components/shopify/sync-page'
import { AuthContext, type AuthContextValue } from '@/auth/auth-context'
import type { OutboundQueueJob, ShopifyStatus } from '@/types/shopify'

// The dashboard's data half, fed the payload GET /api/v1/shopify/status now
// returns: DB-backed totals (including the variant count), per-resource
// last-sync stamps, recent `sync_logs` rows (action + status + message) and
// the outbound queue counters. renderToStaticMarkup never runs effects, so
// the page itself can only show its loading state — the view is where the
// data contract is pinned.

const status: ShopifyStatus = {
  configured: true,
  store: 'opal-line-test',
  syncing: false,
  totals: { orders: 128, products: 42, variants: 96, customers: 310, inventory: 512, price: 42 },
  lastSync: {
    orders: '2026-12-03T10:00:00.000Z',
    products: '2026-12-02T10:00:00.000Z',
    customers: '2026-12-01T10:00:00.000Z',
    inventory: '2026-12-03T09:30:00.000Z',
  },
  lastError: null,
  logs: [
    {
      id: 'LOG-1',
      resource: 'orders',
      status: 'success',
      time: '2026-12-03T10:00:00.000Z',
      action: 'Imported',
    },
    {
      id: 'LOG-2',
      resource: 'price',
      status: 'skipped',
      time: '2026-12-02T10:00:00.000Z',
      action: 'Price Update (skipped: over Shopify price cap)',
      message: 'Skipped 1524: price 49418.09 exceeds Shopify\'s $10,000 USD variant cap',
    },
  ],
  queue: { pending: 2, failed: 1 },
  lastSyncAt: '2026-12-03T10:00:00.000Z',
}

function render(overrides: Partial<ShopifyStatus> = {}, dbSyncInfo: Record<string, string> | null = null) {
  return renderToStaticMarkup(<ShopifyStatusView status={{ ...status, ...overrides }} dbSyncInfo={dbSyncInfo} />)
}

test('DB-backed counters render, including the variant count', () => {
  const html = render()
  assert.match(html, />Orders Synced</)
  assert.match(html, />128</, 'orders count comes from the database')
  assert.match(html, />Variants Synced</, 'the variant count is surfaced')
  assert.match(html, />96</, 'variant count value')
  assert.match(html, />Products Synced</)
  assert.match(html, />Customers Synced</)
  assert.match(html, />Inventory Lines</)
  assert.match(html, />512</)
})

test('per-resource last-sync stamps survive a backend restart', () => {
  const html = render()
  const labels = html.match(/Last sync [^<]+/g) ?? []
  assert.ok(labels.length >= 4, `every card carries a last-sync stamp: ${labels.join(' | ')}`)
  assert.doesNotMatch(html, />Not synced</, 'a restart does not reset the cards to "Not synced"')
})

test('recent sync logs render their action, status and message', () => {
  const html = render()
  assert.doesNotMatch(html, /No syncs yet/, 'a populated log list is not an empty state')
  assert.match(html, /· Imported/, 'the log action is shown next to the resource')
  assert.match(html, />Success</)
  assert.match(html, />Skipped</, 'a skipped row reads as Skipped, not Failed')
  assert.match(html, /· Price Update \(skipped: over Shopify price cap\)/)
  assert.match(html, /exceeds Shopify/, 'the reason is shown')
  assert.match(html, /\$10,000 USD variant cap/, 'including the cap that triggered it')
})

test('an empty log list keeps the honest empty state', () => {
  const html = render({ logs: [] })
  assert.match(html, /No syncs yet/)
})

test('the outbound queue counters only appear when there is work', () => {
  const busy = render()
  assert.match(busy, /2 queued/, 'pending jobs are surfaced')
  assert.match(busy, /1 failed/, 'failed jobs are surfaced in red')

  const idle = render({ queue: { pending: 0, failed: 0 } })
  assert.doesNotMatch(idle, /queued/, 'an idle queue stays out of the way')
})

test('the store domain and connection badge come from the shell fields', () => {
  const html = render()
  assert.match(html, />Connected</)
  assert.match(html, /opal-line-test\.myshopify\.com/)
})

// ── Order auto-sync truthfulness (P1-6) ──────────────────────────────────────

test('a disabled order auto-sync names the env hard-off instead of implying a schedule', () => {
  const html = render({
    orderAutoSync: {
      running: false,
      lastRunAt: null,
      nextRunAt: null,
      consecutiveFailures: 0,
      intervalSeconds: 0,
      enabled: false,
      hardOffByEnv: true,
    },
  })
  assert.match(html, /Order auto-sync: off \(ORDER_AUTO_SYNC_INTERVAL_SECONDS=0\)/, 'the cause is named')
  assert.doesNotMatch(html, /Order auto-sync: every/, 'no fake schedule')
})

test('an enabled order auto-sync shows the resolved interval', () => {
  const html = render({
    orderAutoSync: {
      running: false,
      lastRunAt: '2026-12-17T10:00:00.000Z',
      nextRunAt: '2026-12-17T10:01:30.000Z',
      consecutiveFailures: 0,
      intervalSeconds: 90,
      enabled: true,
      hardOffByEnv: false,
    },
  })
  assert.match(html, /Order auto-sync: every 90s/)
  assert.doesNotMatch(html, /ORDER_AUTO_SYNC_INTERVAL_SECONDS/)
})

test('no auto-sync field yet → the badge stays out of the way', () => {
  const html = render({ orderAutoSync: undefined })
  assert.doesNotMatch(html, /Order auto-sync/)
})

test('formatIntervalSeconds renders human units', () => {
  assert.equal(formatIntervalSeconds(0), 'off')
  assert.equal(formatIntervalSeconds(45), '45s')
  assert.equal(formatIntervalSeconds(90), '90s')
  assert.equal(formatIntervalSeconds(900), '15m')
  assert.equal(formatIntervalSeconds(7200), '2h')
})

// ── Sync Now feedback (P2-1) ─────────────────────────────────────────────────

test('a refused sync (ok: false) is shown as a clear notice', () => {
  const html = renderToStaticMarkup(<SyncNote note={{ ok: false, message: 'A sync is already in progress' }} />)
  assert.match(html, /A sync is already in progress/, 'the refusal reaches the user')
  assert.match(html, /bg-amber-500\/10/, 'refusals read as a warning, not a success')
})

test('a confirmed sync reads as a success and no note renders nothing', () => {
  const ok = renderToStaticMarkup(<SyncNote note={{ ok: true, message: 'Shopify sync complete — 12 products up to date.' }} />)
  assert.match(ok, /Shopify sync complete/)
  assert.match(ok, /bg-success-50/)
  assert.equal(renderToStaticMarkup(<SyncNote note={null} />), '')
})

// ── View-only action gating (P1-13) ──────────────────────────────────────────

/** Minimal AuthProvider stand-in: `view` always, everything else per grant. */
function fakeAuth(grant: { create?: boolean; edit?: boolean } = {}): AuthContextValue {
  return {
    currentUser: null,
    permissions: {},
    permissionsMeta: null,
    users: [],
    loading: false,
    sessionUnavailable: false,
    login: async () => {},
    logout: () => {},
    hasPermission: () => true,
    hasPagePermission: (_path, action) =>
      action === 'view' ? true : action === 'create' ? Boolean(grant.create) : Boolean(grant.edit),
    refresh: async () => {},
  }
}

function renderDashboard(grant: { create?: boolean; edit?: boolean } = {}): string {
  return renderToStaticMarkup(
    <AuthContext.Provider value={fakeAuth(grant)}>
      <ShopifyDashboardPage />
    </AuthContext.Provider>,
  )
}

test('a view-only role never sees the dashboard Sync Now button', () => {
  const html = renderDashboard()
  assert.doesNotMatch(html, /Sync Now/, 'a view-only click would only 403')
  assert.match(html, /Refresh/, 'view actions stay available')
})

test('a create-granted role sees Sync Now', () => {
  const html = renderDashboard({ create: true })
  assert.match(html, /Sync Now/)
})

function renderOrdersSyncPage(grant: { create?: boolean; edit?: boolean } = {}): string {
  return renderToStaticMarkup(
    <AuthContext.Provider value={fakeAuth(grant)}>
      <ShopifySyncPage
        title="Orders Sync"
        subtitle="Orders imported from Shopify."
        resourceLabel="Orders"
        resource="orders"
        path="/shopify/orders"
        icon={ShoppingBag}
        loader={() => Promise.resolve({ syncedAt: null, data: [] })}
        columns={[]}
      />
    </AuthContext.Provider>,
  )
}

test('the shared sync page gates Sync Now on the page create grant', () => {
  const viewOnly = renderOrdersSyncPage()
  assert.doesNotMatch(viewOnly, /Sync Now/, 'view-only: no button that can only 403')
  assert.match(viewOnly, /Refresh/, 'Refresh is a view action')

  const editor = renderOrdersSyncPage({ create: true })
  assert.match(editor, /Sync Now/)
})

// ── Failed outbound queue inspection & retry (Shopify Batch 5) ───────────────

const failedJob: OutboundQueueJob = {
  id: 'job-price-1',
  kind: 'price',
  productId: 'prod-1',
  productSku: 'RING-925',
  status: 'failed',
  attempts: 6,
  nextAttemptAt: null,
  lastError: 'Shopify API error 403: The access token is missing required scopes',
  updatedAt: '2026-12-19T10:00:00.000Z',
}

function openChip(overrides: Partial<Parameters<typeof ShopifyStatusView>[0]> = {}): string {
  return renderToStaticMarkup(
    <ShopifyStatusView
      status={status}
      failedJobsOpen
      failedJobs={[failedJob]}
      canRetryFailedJobs
      onToggleFailedJobs={() => {}}
      onRetryFailedJob={() => {}}
      {...overrides}
    />,
  )
}

test('the red "N failed" chip is a button that opens the failed-jobs panel', () => {
  const html = openChip()
  const buttons = html.match(/<button[^>]*>/g) ?? []
  const chip = buttons.find((b) => b.includes('aria-label="1 failed outbound jobs — hide details"'))
  assert.ok(chip, `the chip must be a real button: ${buttons.join(' | ')}`)
  assert.ok(chip.includes('aria-expanded="true"'), 'the button reports the expanded state')

  assert.match(html, /Failed outbound pushes/)
  assert.match(html, /Price/, 'the job kind is named')
  assert.match(html, /RING-925/, 'the target product is named')
  assert.match(html, /missing required scopes/, 'lastError is shown verbatim')
  assert.match(html, /6 attempts/, 'the exhausted attempt count is visible')
  assert.match(html, />Retry</, 'a retry control is offered to an editor')
})

test('the Retry button is gated by the shopify:edit grant', () => {
  const editor = openChip()
  assert.match(editor, />Retry</, 'an editor can re-run the job')

  const viewer = openChip({ canRetryFailedJobs: false })
  assert.doesNotMatch(viewer, />Retry</, 'a view-only role never sees a control that would 403')
  assert.match(viewer, /missing required scopes/, 'the diagnosis is still shown')
  assert.match(viewer, /Failed outbound pushes/, 'so is the job itself')
})

test('Dismiss sits beside Retry, behind the same shopify:edit grant', () => {
  const editor = openChip({ canDismissFailedJobs: true, onDismissFailedJob: () => {} })
  assert.match(editor, />Retry</, 'an editor can still re-run the job')
  assert.match(editor, />Dismiss</, 'and can drop one that retrying could only fail again')
  assert.match(editor, /aria-label="1 failed outbound jobs — hide details"/, 'the chip is unchanged')

  // Retry granted but no dismiss handler wired: never an orphan control.
  const retryOnly = openChip()
  assert.doesNotMatch(retryOnly, />Dismiss</, 'Dismiss renders only with its handler')

  // Both actions take the identical grant, so a view-only role loses both.
  const viewer = openChip({ canRetryFailedJobs: false, canDismissFailedJobs: false })
  assert.doesNotMatch(viewer, />Dismiss</, 'a view-only role is never offered Dismiss')
  assert.doesNotMatch(viewer, />Retry</, 'nor the Retry beside it')
  assert.match(viewer, /missing required scopes/, 'the diagnosis is still shown')
})

test('the page feeds Dismiss the exact grant it feeds Retry', () => {
  // `hasPagePermission('/shopify/dashboard', 'edit')` is read once; wiring the
  // two buttons to different grants would let the panel offer a control the
  // other half of the page thinks the role cannot use.
  const page = readFileSync(new URL('./ShopifyDashboard.tsx', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
  assert.ok(
    page.includes('canDismissFailedJobs={canRetryFailedJobs}'),
    'Dismiss reuses the Retry grant rather than reading the permission again',
  )
  assert.ok(page.includes('onDismissFailedJob={(id) => void dismissFailedJob(id)}'), 'the page wires the handler')
  assert.ok(page.includes('shopifyApi.dismissOutboundJob(id)'), 'and posts to the dismiss endpoint')
})

test('an empty or still-loading panel says so instead of showing nothing', () => {
  assert.match(
    renderToStaticMarkup(<FailedJobsPanel jobs={[]} />),
    /No failed jobs/,
    'an empty queue reads as "clear", not as a broken panel',
  )
  assert.match(
    renderToStaticMarkup(<FailedJobsPanel jobs={null} loading />),
    /Loading failed jobs/,
  )
})

test('the outbound queue chip only becomes a button when there are failures', () => {
  const pendingOnly = renderToStaticMarkup(<ShopifyStatusView status={{ ...status, queue: { pending: 3, failed: 0 } }} />)
  assert.match(pendingOnly, /3 queued/)
  assert.doesNotMatch(pendingOnly, /failed/, 'nothing failed → no inspector to open')
  assert.doesNotMatch(pendingOnly, /<button[^>]*aria-label="\d+ failed outbound jobs/, 'no dead button')

  const idle = renderToStaticMarkup(<ShopifyStatusView status={{ ...status, queue: { pending: 0, failed: 0 } }} />)
  assert.doesNotMatch(idle, /queued/, 'an idle queue stays out of the way')
})

// ── resourceLabel completeness (P2-10) ───────────────────────────────────────

test('resourceLabel names every sync resource, including price', () => {
  assert.equal(resourceLabel.price, 'Price', 'a price sync log must not render as the raw word "price"')
  for (const resource of ['orders', 'products', 'customers', 'inventory', 'price']) {
    assert.ok(resourceLabel[resource], `resourceLabel.${resource} is present`)
  }
})
