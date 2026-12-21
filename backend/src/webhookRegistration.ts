import { config, normalizeShopDomain } from './config'
import { logger } from './logger'

/**
 * Auto-registration of Shopify webhooks. Shopify must be able to reach the
 * backend over the public internet, so PUBLIC_BASE_URL must be set (e.g. an
 * ngrok/Cloudflare tunnel URL or the production domain). Localhost/UNSET is
 * skipped — the desktop app is unreachable from Shopify, and its order feed
 * comes from the background order poll instead (`orderAutoSync.ts`).
 *
 * Topics handled by /api/v1/webhooks/shopify:
 *   orders/create, orders/updated, orders/edited, orders/paid,
 *   orders/cancelled, orders/fulfilled, orders/partially_fulfilled,
 *   fulfillments/create, fulfillments/update,
 *   refunds/create, products/update, products/delete,
 *   customers/create, customers/update
 *
 * Every handled topic is registered here: "Verify & Repair Webhooks" (and the
 * Connections page) compare the store against THIS list, so a topic the
 * backend processes but never subscribes would read as "All registered" while
 * the deliveries never arrived.
 *
 * There is no `fulfillments/cancelled` topic in Shopify's API; a cancelled
 * fulfillment arrives as `fulfillments/update` and as `orders/updated`.
 *
 * `orders/paid` and `refunds/create` drive loyalty points: a paid order earns,
 * a refund reverses proportionally, a cancellation reverses in full. Both are
 * idempotent, so Shopify retries are harmless.
 */

export const WEBHOOK_TOPICS = [
  'orders/create',
  'orders/updated',
  'orders/edited',
  'orders/paid',
  'orders/cancelled',
  'orders/fulfilled',
  // Handled since the order pipeline gained partial fulfilment — until now it
  // was processed but never subscribed, so it could never fire.
  'orders/partially_fulfilled',
  'fulfillments/create',
  'fulfillments/update',
  'refunds/create',
  'products/update',
  // products/delete flags the local row inactive (shopifyProductWebhook).
  'products/delete',
  'customers/create',
  // customers/update re-runs the customer import (index.ts customers/*).
  'customers/update',
] as const

interface ShopifyWebhook {
  id: number
  topic: string
  address: string
}

/** Backoff between attempts. A cold Render instance often fails the first call. */
export const WEBHOOK_RETRY_DELAYS_MS = [500, 2000, 5000] as const

/** Deadline for one Admin API call during registration (was unbounded). */
export const WEBHOOK_REQUEST_TIMEOUT_MS = 20_000

/**
 * The public base URL Shopify may call, or null when this instance cannot be
 * reached from the internet (desktop app on localhost, or unconfigured).
 */
export function resolvePublicBaseUrl(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = env.PUBLIC_BASE_URL?.trim()
  if (!raw) return null
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    return null
  }
  // Shopify only delivers to public HTTPS endpoints.
  if (parsed.protocol !== 'https:') return null
  // Match the HOSTNAME, not the whole string: a tunnel domain with a path must
  // still work, while any localhost/loopback variant (with or without a path)
  // is correctly skipped on the desktop app.
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '0.0.0.0') return null
  return raw.replace(/\/+$/, '') || null
}

/** Shopify's public hostname for the configured store. */
export function shopifyAdminHost(shop: string): string {
  return `${normalizeShopDomain(shop)}.myshopify.com`
}

/** The one-line reason a fetch blew up, with undici's hidden cause restored. */
export function describeFetchError(err: unknown): string {
  if (!(err instanceof Error)) return String(err)
  const cause = (err as { cause?: { code?: string; message?: string } }).cause
  const detail = cause?.code ?? cause?.message
  return detail ? `${err.message} (${detail})` : err.message
}

export interface WebhookRegistrationDeps {
  /** Test seam: avoids real network calls. */
  fetchImpl?: typeof fetch
  env?: NodeJS.ProcessEnv
  sleep?: (ms: number) => Promise<void>
  shop?: string
  token?: string
  apiVersion?: string
}

export interface WebhookRegistrationReport {
  /** Topics newly created or re-pointed during this call. */
  registered: string[]
  /** Topics already pointing at the current address. */
  unchanged: string[]
  /**
   * Topics Shopify refused, with the reason the admin has to act on.
   *
   * `status` alone ("403") told the operator nothing about WHICH scope to
   * grant, so every failure now carries a human `reason` — Shopify's own error
   * text when it sent one, plus the scope hint for the topic.
   */
  failed: Array<{ topic: string; status: number; reason: string }>
  /** Set when nothing was attempted, with the reason. */
  skipped: 'not-configured' | 'no-public-base-url' | null
  /** Set when the whole run could not complete (network/API failure). */
  error?: string
}

/**
 * Shopify's Admin API error body comes in several shapes
 * (`{ errors: "…" }`, `{ errors: { topic: ["…"] } }`, GraphQL
 * `{ errors: [{ message }] }`) — flatten them all into one readable line.
 */
export function flattenShopifyErrors(value: unknown, depth = 0): string[] {
  if (depth > 5) return []
  if (typeof value === 'string') return value.trim() ? [value.trim()] : []
  if (Array.isArray(value)) return value.flatMap((v) => flattenShopifyErrors(v, depth + 1))
  if (value && typeof value === 'object') {
    return Object.values(value as Record<string, unknown>).flatMap((v) => flattenShopifyErrors(v, depth + 1))
  }
  return []
}

/** The Admin API scope a topic's subscription needs, by topic prefix. */
const WEBHOOK_SCOPE_BY_PREFIX: Array<[prefix: string, scope: string]> = [
  ['fulfillments/', 'read_fulfillments'],
  ['refunds/', 'read_orders'],
  ['orders/', 'read_orders'],
  ['products/', 'read_products'],
  ['customers/', 'read_customers'],
]

/** The scope to grant in Shopify Admin for this topic (null when unknown). */
export function webhookScopeForTopic(topic: string): string | null {
  for (const [prefix, scope] of WEBHOOK_SCOPE_BY_PREFIX) {
    if (topic.startsWith(prefix)) return scope
  }
  return null
}

/**
 * One line an admin can act on: what Shopify said, plus exactly which scope
 * and setting to fix. Used for every per-topic registration failure.
 */
export function describeWebhookFailure(topic: string, status: number, body: unknown): string {
  const detail = flattenShopifyErrors(body).join('; ')
  const parts: string[] = [detail || `Shopify answered HTTP ${status}`]
  const looksLikeScope = status === 403 || status === 401 || /scope|permission|access/i.test(detail)
  if (looksLikeScope) {
    const scope = webhookScopeForTopic(topic)
    parts.push(
      scope
        ? `Add the ${scope} scope under Shopify Admin → Settings → Apps and sales channels → your app → Configuration → Admin API access scopes, then reinstall the app.`
        : 'Add the Admin API scope this topic needs under Shopify Admin → Settings → Apps and sales channels → your app → Configuration → Admin API access scopes, then reinstall the app.',
    )
  }
  return parts.join(' — ')
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms)
    t.unref?.()
  })
}

function isTransientStatus(status: number): boolean {
  return status === 429 || status >= 500
}

/**
 * One Admin API call with retries on transport errors, 429 and 5xx.
 * 4xx answers are Shopify's verdict and are returned immediately.
 */
async function shopifyApi<T>(
  method: string,
  resource: string,
  body: unknown,
  deps: WebhookRegistrationDeps,
): Promise<{ status: number; json: T | null }> {
  const shop = deps.shop ?? config.shop
  const token = deps.token ?? config.accessToken
  const version = deps.apiVersion ?? config.apiVersion
  if (!shop || !token) return { status: 0, json: null }

  const url = `https://${shopifyAdminHost(shop)}/admin/api/${version}/${resource}`
  const fetchImpl = deps.fetchImpl ?? fetch
  const sleep = deps.sleep ?? sleepMs
  let lastError: unknown = null

  for (let attempt = 0; attempt <= WEBHOOK_RETRY_DELAYS_MS.length; attempt++) {
    try {
      const res = await fetchImpl(url, {
        method,
        headers: { 'X-Shopify-Access-Token': token, 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        // Deadline: a hung admin.myshopify.com must not stall boot forever
        // (the old call had no timeout at all).
        signal: AbortSignal.timeout(WEBHOOK_REQUEST_TIMEOUT_MS),
      })
      const json = (await res.json().catch(() => null)) as T | null
      if (isTransientStatus(res.status) && attempt < WEBHOOK_RETRY_DELAYS_MS.length) {
        lastError = new Error(`Shopify API ${method} ${resource} answered HTTP ${res.status}`)
        // Honour Retry-After when Shopify sends one; fall back to the fixed
        // ladder so a 429 storm still backs off.
        const retryAfter = Number(res.headers?.get?.('retry-after') ?? '')
        await sleep(Number.isFinite(retryAfter) && retryAfter >= 0 ? retryAfter * 1000 : WEBHOOK_RETRY_DELAYS_MS[attempt])
        continue
      }
      return { status: res.status, json }
    } catch (err) {
      lastError = err
      if (attempt >= WEBHOOK_RETRY_DELAYS_MS.length) break
      logger.debug(
        { attempt: attempt + 1, method, resource, error: describeFetchError(err) },
        'Webhook registration request failed — retrying',
      )
      await sleep(WEBHOOK_RETRY_DELAYS_MS[attempt])
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError ?? 'Webhook request failed'))
}

export interface WebhookHealthEntry {
  topic: string
  status: 'registered' | 'missing' | 'stale'
  address?: string
  id?: number
}

/**
 * Compare Shopify's registered webhooks against the topics we handle.
 * 'stale' = topic registered but pointing at an old URL.
 */
export async function getWebhookHealth(deps: WebhookRegistrationDeps = {}): Promise<{
  publicBaseUrl: string | null
  expectedAddress: string | null
  entries: WebhookHealthEntry[]
  healthy: boolean
}> {
  const base = resolvePublicBaseUrl(deps.env ?? process.env)
  const expectedAddress = base ? `${base}/api/v1/webhooks/shopify` : null
  const entries: WebhookHealthEntry[] = []
  let existing: ShopifyWebhook[] = []
  try {
    const list = await shopifyApi<{ webhooks: ShopifyWebhook[] }>('GET', 'webhooks.json?limit=250', undefined, deps)
    existing = list.json?.webhooks ?? []
  } catch (err) {
    logger.warn({ error: describeFetchError(err) }, 'Webhook health: failed to list webhooks')
  }
  for (const topic of WEBHOOK_TOPICS) {
    const match = existing.find((w) => w.topic === topic)
    if (!match) entries.push({ topic, status: 'missing' })
    else if (expectedAddress && match.address !== expectedAddress) entries.push({ topic, status: 'stale', address: match.address, id: match.id })
    else entries.push({ topic, status: 'registered', address: match.address, id: match.id })
  }
  // Without a public address there is nothing Shopify could be registered to;
  // a row pointing at some old URL must NOT be reported as healthy.
  const healthy = Boolean(expectedAddress) && entries.every((e) => e.status === 'registered')
  return { publicBaseUrl: base, expectedAddress, entries, healthy }
}

/**
 * Idempotently ensure every topic we handle points at our webhook endpoint.
 * Called once at server startup; failures only log — never block boot.
 */
export async function registerShopifyWebhooks(deps: WebhookRegistrationDeps = {}): Promise<WebhookRegistrationReport> {
  const report: WebhookRegistrationReport = { registered: [], unchanged: [], failed: [], skipped: null }
  const shop = deps.shop ?? config.shop
  const token = deps.token ?? config.accessToken

  if (!(shop && token)) {
    report.skipped = 'not-configured'
    logger.debug('Webhook registration skipped — Shopify is not configured')
    return report
  }

  const base = resolvePublicBaseUrl(deps.env ?? process.env)
  if (!base) {
    report.skipped = 'no-public-base-url'
    // Expected on the desktop app: Shopify can never reach localhost. Order
    // polling covers it, so this is information, not a warning.
    logger.info('Shopify webhooks not registered — no public HTTPS base URL on this instance; order auto-sync keeps Sales Orders current')
    return report
  }

  try {
    const address = `${base}/api/v1/webhooks/shopify`
    const list = await shopifyApi<{ webhooks: ShopifyWebhook[] }>('GET', 'webhooks.json?limit=250', undefined, deps)
    const existing = list.json?.webhooks ?? []
    const registered = new Set(existing.filter((w) => w.address === address).map((w) => w.topic))
    report.unchanged = WEBHOOK_TOPICS.filter((t) => registered.has(t))

    for (const topic of WEBHOOK_TOPICS) {
      if (registered.has(topic)) continue
      // Re-point a stale webhook for the same topic instead of piling up duplicates
      const stale = existing.find((w) => w.topic === topic && w.address !== address)
      if (stale) {
        const upd = await shopifyApi('PUT', `webhooks/${stale.id}.json`, { webhook: { address } }, deps)
        if (upd.status === 200 || upd.status === 201) {
          report.registered.push(topic)
          logger.info({ topic, address }, 'Webhook re-pointed to current PUBLIC_BASE_URL')
        } else {
          const reason = describeWebhookFailure(topic, upd.status, upd.json)
          report.failed.push({ topic, status: upd.status, reason })
          logger.warn({ topic, status: upd.status, reason, body: JSON.stringify(upd.json)?.slice(0, 200) }, 'Webhook re-point failed')
        }
        continue
      }
      const created = await shopifyApi('POST', 'webhooks.json', { webhook: { topic, address, format: 'json' } }, deps)
      if (created.status === 201 || created.status === 200) {
        report.registered.push(topic)
        logger.info({ topic, address }, 'Webhook registered with Shopify')
      } else {
        const reason = describeWebhookFailure(topic, created.status, created.json)
        report.failed.push({ topic, status: created.status, reason })
        logger.warn({ topic, status: created.status, reason, body: JSON.stringify(created.json)?.slice(0, 200) }, 'Webhook registration failed')
      }
    }
  } catch (err) {
    // Transport-level failure (DNS/connect/TLS) after every retry. The cause
    // used to be swallowed — undici hides it behind "fetch failed".
    report.error = describeFetchError(err)
    logger.warn({ error: report.error }, 'Webhook registration error (non-fatal) — order auto-sync still runs')
  }
  return report
}
