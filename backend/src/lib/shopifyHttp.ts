import { fetchWithTimeout } from './fetchTimeout'
import { noteShopifyVersionDrift } from '../shopifyApiVersion'
import { noteShopifyCallLimit } from '../shopifyCallLimit'
import { config } from '../config'

/**
 * One hardened Shopify HTTP path shared by every outbound call.
 *
 * The Admin API calls used to be a mix of `shopifyFetch` (timeout only),
 * bare `fetch` (no timeout at all) and hand-rolled retry loops that ignored
 * `Retry-After`. This helper gives all of them the same behaviour:
 *
 *   - a hard deadline on every attempt (`SHOPIFY_REQUEST_TIMEOUT_MS`),
 *   - the `X-Shopify-API-Version` drift check,
 *   - 429 → always retried (the request was rejected, never processed),
 *     honouring `Retry-After` when Shopify sends it,
 *   - 5xx and transport errors only when the caller says they are safe:
 *     a create must never be replayed after an ambiguous timeout, while a
 *     read or a full-document update may be.
 *
 * Retries are bounded by `attempts` and the delay grows exponentially from
 * `baseDelayMs` (capped), so a throttled call can never spin.
 */
export const SHOPIFY_REQUEST_TIMEOUT_MS = 20_000
const MAX_RETRY_DELAY_MS = 10_000

export interface ShopifyHttpOptions {
  /** Total attempts including the first. 1 (default) = no retry. */
  attempts?: number
  /** First backoff step; doubles per attempt. */
  baseDelayMs?: number
  /** Retry 5xx answers as well (only safe for idempotent calls). */
  retry5xx?: boolean
  /** Retry transport errors / timeouts (only safe when a replay cannot duplicate work). */
  retryNetwork?: boolean
  /** Per-attempt deadline. Exposed for tests. */
  timeoutMs?: number
  /** Injectable sleeper so tests never wait on real backoff. */
  sleep?: (ms: number) => Promise<void>
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/** `Retry-After` in milliseconds (seconds form only, as Shopify sends). */
export function retryAfterMs(header: string | null | undefined): number | null {
  if (!header) return null
  const seconds = Number(String(header).trim())
  if (!Number.isFinite(seconds) || seconds < 0) return null
  return Math.round(seconds * 1000)
}

/** Delay before attempt `attempt` (0-based): Retry-After when present, else exponential. */
export function transientRetryDelayMs(res: Response, attempt: number, baseDelayMs: number): number {
  const fromHeader = retryAfterMs(res.headers?.get?.('retry-after') ?? null)
  if (fromHeader !== null) return Math.min(fromHeader, MAX_RETRY_DELAY_MS)
  return Math.min(baseDelayMs * 2 ** attempt, MAX_RETRY_DELAY_MS)
}

/**
 * Fetch a Shopify URL with timeout, version-drift detection and bounded
 * transient retries. Never swallows a non-retryable answer: 4xx and the final
 * attempt's response are returned to the caller as-is.
 */
export async function shopifyHttpFetch(
  input: Parameters<typeof fetch>[0],
  init?: RequestInit,
  options: ShopifyHttpOptions = {},
): Promise<Response> {
  const attempts = Math.max(1, Math.floor(options.attempts ?? 1))
  const baseDelayMs = options.baseDelayMs ?? 1000
  const timeoutMs = options.timeoutMs ?? SHOPIFY_REQUEST_TIMEOUT_MS
  const sleep = options.sleep ?? defaultSleep

  let lastError: unknown = null
  for (let attempt = 0; attempt < attempts; attempt++) {
    const isLast = attempt === attempts - 1
    let res: Response
    try {
      res = await fetchWithTimeout(input, init, timeoutMs, 'Shopify')
      // A response without a usable header map (test doubles) must never
      // break the call itself.
      try {
        noteShopifyVersionDrift(config.apiVersion, res.headers.get('x-shopify-api-version'))
      } catch {
        /* no header map — nothing to compare */
      }
      // The call-limit header is the only early warning before a 429: warn
      // (rate-limited) once the bucket is >= 80% full.
      try {
        noteShopifyCallLimit(res.headers.get('x-shopify-shop-api-call-limit'))
      } catch {
        /* no header map — nothing to inspect */
      }
    } catch (err) {
      lastError = err
      if (isLast || !options.retryNetwork) throw err
      await sleep(Math.min(baseDelayMs * 2 ** attempt, MAX_RETRY_DELAY_MS))
      continue
    }

    const retryable = res.status === 429 || (Boolean(options.retry5xx) && res.status >= 500)
    if (retryable && !isLast) {
      await sleep(transientRetryDelayMs(res, attempt, baseDelayMs))
      continue
    }
    return res
  }
  /* istanbul ignore next — every path above returns or throws */
  throw lastError instanceof Error ? lastError : new Error('Shopify request failed')
}

/** Convenience: does this answer warrant a retry under `options`? */
export function isTransientShopifyStatus(status: number, retry5xx: boolean): boolean {
  return status === 429 || (retry5xx && status >= 500)
}
