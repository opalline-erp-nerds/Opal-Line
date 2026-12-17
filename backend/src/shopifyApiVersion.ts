import { logger } from './logger'

/**
 * Shopify Admin API version policy.
 *
 * Shopify retires a version 12 months after release and — silently — answers a
 * request for a retired version with the oldest version it still serves. The
 * only evidence is the `X-Shopify-API-Version` response header, so version
 * drift has to be detected from responses instead of trusted from the config.
 *
 * Everything in here is pure (no config, no db) so the policy can be unit
 * tested without a store or a database.
 */

/** Fallback used when `SHOPIFY_API_VERSION` is unset or blank. */
export const DEFAULT_SHOPIFY_API_VERSION = '2026-10'

/**
 * Shopify ships four releases a year (January, April, July, October), so a
 * valid version is `YYYY-01 | YYYY-04 | YYYY-07 | YYYY-10`. Anything else is
 * a typo that would silently fall forward to whatever the shop still serves.
 */
const SHOPIFY_API_VERSION_PATTERN = /^\d{4}-(01|04|07|10)$/

/** True for a syntactically valid Shopify Admin API version. */
export function isValidShopifyApiVersion(value: unknown): boolean {
  return typeof value === 'string' && SHOPIFY_API_VERSION_PATTERN.test(value.trim())
}

/** True when Shopify answered with a different version than we asked for. */
export function shopifyVersionDrift(requested: unknown, actual: unknown): boolean {
  const want = typeof requested === 'string' ? requested.trim() : ''
  const got = typeof actual === 'string' ? actual.trim() : ''
  if (!want || !got) return false
  return want !== got
}

/**
 * One warning per (requested → actual) pair per hour: a fall-forward affects
 * every call in the process, so logging it on each response would drown the
 * log without adding information. `now` is injectable for tests.
 */
const DRIFT_WARN_WINDOW_MS = 60 * 60 * 1000
const driftWarnedAt = new Map<string, number>()

/** Test hook: forget which drifts have already been warned about. */
export function resetShopifyVersionDriftWarnings(): void {
  driftWarnedAt.clear()
}

/**
 * True when this drift should produce a log line right now (rate-limited),
 * and records the warning time when it returns true.
 */
export function shouldWarnVersionDrift(requested: string, actual: string, now = Date.now()): boolean {
  const key = `${requested}->${actual}`
  const last = driftWarnedAt.get(key) ?? 0
  if (now - last < DRIFT_WARN_WINDOW_MS) return false
  driftWarnedAt.set(key, now)
  return true
}

/**
 * Log a version-drift warning (rate-limited). Returns true when a warning was
 * emitted so callers/tests can assert on it without reading the log stream.
 */
export function noteShopifyVersionDrift(
  requested: string,
  actual: string | null | undefined,
  now = Date.now(),
): boolean {
  if (!shopifyVersionDrift(requested, actual)) return false
  if (!shouldWarnVersionDrift(requested, String(actual), now)) return false
  logger.warn(
    { requested, actual },
    'Shopify answered with a different Admin API version than requested — SHOPIFY_API_VERSION is unsupported or sunsetting; update it in Settings → Connections (backend/.env)',
  )
  return true
}
