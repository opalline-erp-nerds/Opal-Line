import { logger } from './logger'

/**
 * Shopify's REST Admin API answers every request with
 * `X-Shopify-Shop-Api-Call-Limit: <used>/<bucket>` (the default bucket is 40
 * requests per 40 seconds). Shopify never tells you in the body that you are
 * about to be throttled — the header is the only early warning, and a 429
 * arrives only after the bucket is already full.
 *
 * Everything here is pure (no config, no db) so the policy can be unit tested
 * without a store, exactly like `shopifyApiVersion.ts`.
 */

/** Warn once utilization reaches 80% — 32/40 on Shopify's default bucket. */
export const CALL_LIMIT_WARN_RATIO = 0.8

export interface ShopifyCallLimit {
  used: number
  bucket: number
}

/**
 * Parse `used/bucket`. Returns null for a missing, malformed or
 * non-numeric header (test doubles, proxies stripping it, GraphQL responses
 * that do not carry it) — never throws.
 */
export function parseShopifyCallLimit(header: string | null | undefined): ShopifyCallLimit | null {
  if (typeof header !== 'string') return null
  const match = header.trim().match(/^(\d+)\s*\/\s*(\d+)$/)
  if (!match) return null
  const used = Number(match[1])
  const bucket = Number(match[2])
  if (!Number.isFinite(used) || !Number.isFinite(bucket) || bucket <= 0) return null
  return { used, bucket }
}

/** True when utilization has reached the warning threshold. */
export function callLimitNearThrottle(limit: ShopifyCallLimit | null, ratio = CALL_LIMIT_WARN_RATIO): boolean {
  if (!limit || limit.bucket <= 0) return false
  return limit.used / limit.bucket >= ratio
}

/** One warning per observed `used/bucket` reading per hour. */
const WARN_WINDOW_MS = 60 * 60 * 1000
const warnedAt = new Map<string, number>()

/** Test hook: forget which readings have already been warned about. */
export function resetShopifyCallLimitWarnings(): void {
  warnedAt.clear()
}

/** True when this reading should produce a log line right now (rate-limited). */
export function shouldWarnCallLimit(key: string, now = Date.now()): boolean {
  const last = warnedAt.get(key) ?? 0
  if (now - last < WARN_WINDOW_MS) return false
  warnedAt.set(key, now)
  return true
}

/**
 * Inspect the header and `logger.warn` when the bucket is >= 80% full.
 *
 * Returns true when a warning was emitted, so callers/tests can assert on it
 * without reading the log stream (the same seam as `noteShopifyVersionDrift`).
 */
export function noteShopifyCallLimit(header: string | null | undefined, now = Date.now()): boolean {
  const limit = parseShopifyCallLimit(header)
  if (!limit || !callLimitNearThrottle(limit)) return false
  const key = `${limit.used}/${limit.bucket}`
  if (!shouldWarnCallLimit(key, now)) return false
  const utilization = Math.round((limit.used / limit.bucket) * 100)
  logger.warn(
    { used: limit.used, bucket: limit.bucket, utilization: `${utilization}%` },
    'Shopify API call bucket is >= 80% full — throttling (HTTP 429) is imminent; slow the sync or raise the auto-sync interval',
  )
  return true
}
