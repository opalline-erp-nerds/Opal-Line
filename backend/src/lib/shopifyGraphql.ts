import { logger } from '../logger'

/**
 * Shared handling for HTTP **200** Shopify Admin GraphQL responses.
 *
 * Shopify answers a malformed/deprecated field selection, a plan-gated field or
 * a partial failure with `200 OK` + a non-empty `errors[]` — often alongside a
 * `data` object whose other branches are `null`. Every call site used to deal
 * with that shape on its own: some logged nothing at all and returned the
 * partial `data`, some returned `null` with no operation name in the log, and a
 * few swallowed the array entirely. A silent `errors[]` is how a deprecated
 * field (e.g. `Customer.ordersCount` in API `2026-10`) survived for weeks as a
 * boot-time warning nobody could attribute.
 *
 * This module is the single place that:
 *   - names the operation (`operationNameOf`) so the log line says WHICH query,
 *   - flattens `errors[]` to `{ message, path, code }` so the offending field
 *     is visible (`path` is `customer.ordersCount`),
 *   - logs every non-empty `errors[]` through `logger.warn`, and
 *   - refuses to hand partial `data` back to a caller (`readGraphQLData`), so a
 *     half-empty payload can never overwrite ERP rows with zeroes or blanks.
 */

export interface GraphQLErrorLike {
  message?: string
  path?: Array<string | number>
  extensions?: { code?: string } & Record<string, unknown>
}

export interface DescribedGraphQLError {
  message: string
  /** Dotted path of the offending field, e.g. `customer.ordersCount`. */
  path?: string
  /** Shopify error code when present (`THROTTLED`, `ACCESS_DENIED`, …). */
  code?: string
}

/**
 * The operation a query string declares: `mutation FulfillmentCreate(` →
 * `FulfillmentCreate`. Anonymous documents (`query($q: String!) { … }`) get a
 * stable label from their keyword so the log line is still attributable — the
 * caller may override it with an explicit name.
 */
export function operationNameOf(query: string, fallback = 'anonymous'): string {
  const named = /(?:^|[\s`#])((?:query|mutation|subscription)\s+[_A-Za-z][_0-9A-Za-z]*)/.exec(query)
  if (named) return named[1].split(/\s+/)[1]
  const keyword = /(?:^|[\s`#])(query|mutation|subscription)\s*(?=[({])/.exec(query)
  if (keyword) return `${keyword[1]} (anonymous)`
  return fallback
}

/** Flatten Shopify's `errors[]` into log-friendly records (path + code kept). */
export function describeGraphQLErrors(errors: unknown): DescribedGraphQLError[] {
  if (!Array.isArray(errors)) return []
  return errors.map((raw) => {
    const e = (raw ?? {}) as GraphQLErrorLike
    const path = Array.isArray(e.path) && e.path.length ? e.path.join('.') : undefined
    const code = typeof e.extensions?.code === 'string' ? e.extensions.code : undefined
    return { message: e.message || 'GraphQL error', ...(path ? { path } : {}), ...(code ? { code } : {}) }
  })
}

/**
 * Log a non-empty `errors[]` as a warning. Returns the records that were
 * logged (empty array when there was nothing to log) so tests can assert on the
 * exact payload without a pino spy.
 */
export function logGraphQLErrors(
  operation: string,
  errors: unknown,
  extra: Record<string, unknown> = {},
): DescribedGraphQLError[] {
  const described = describeGraphQLErrors(errors)
  if (described.length === 0) return []
  logger.warn(
    { operation, graphqlErrors: described, ...extra },
    'Shopify GraphQL responded 200 with errors[]',
  )
  return described
}

/**
 * Read an HTTP-200 GraphQL payload.
 *
 * A non-empty `errors[]` means the payload is not trustworthy: it is logged
 * and **`null` is returned even when `data` is present**, so a caller that
 * merges into ERP rows simply skips this round instead of writing the zeroes
 * and blanks a partial payload carries. Clean payloads return `data`.
 */
export function readGraphQLData<T>(payload: unknown, operation: string, extra: Record<string, unknown> = {}): T | null {
  const body = (payload ?? {}) as { data?: T; errors?: unknown }
  if (Array.isArray(body.errors) && body.errors.length > 0) {
    logGraphQLErrors(operation, body.errors, extra)
    return null
  }
  return body.data ?? null
}
