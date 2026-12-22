import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'

import { logger } from '../logger'
import {
  describeGraphQLErrors,
  logGraphQLErrors,
  operationNameOf,
  readGraphQLData,
} from './shopifyGraphql'

/**
 * HTTP 200 + `errors[]` visibility.
 *
 * Shopify answers a deprecated/unknown field selection (the `2026-10`
 * `Customer.ordersCount` removal, for one) with `200 OK` and a populated
 * `errors[]`, often alongside a `data` object whose other branches are null.
 * Every call site used to handle that shape differently: some logged nothing,
 * some logged an unattributable string, and a couple returned the partial
 * `data` straight into a merge that could blank ERP values. These tests pin the
 * shared contract: named operation, message + field path in a `logger.warn`,
 * and `null` instead of partial data.
 */

/** Run `fn` with `logger.warn` captured, always restoring the original. */
function captureWarns<T>(fn: () => T): { result: T; warns: Array<{ args: unknown[] }> } {
  const warns: Array<{ args: unknown[] }> = []
  const original = logger.warn
  const patched = (...args: unknown[]) => {
    warns.push({ args })
  }
  const target = logger as unknown as { warn: unknown }
  const descriptor = Object.getOwnPropertyDescriptor(target, 'warn')
  Object.defineProperty(target, 'warn', { ...descriptor, value: patched, writable: true, configurable: true })
  try {
    return { result: fn(), warns }
  } finally {
    if (descriptor) {
      Object.defineProperty(target, 'warn', { ...descriptor, value: original, writable: true, configurable: true })
    } else {
      delete (target as { warn?: unknown }).warn
    }
  }
}

test('operationNameOf names the operation the log line must carry', () => {
  assert.equal(operationNameOf('query RecentOrders($first: Int!) { orders { nodes { id } } }'), 'RecentOrders')
  assert.equal(operationNameOf('  mutation FulfillmentCreate($f: FulfillmentInput!) { fulfillmentCreate }'), 'FulfillmentCreate')
  assert.equal(operationNameOf('`#graphql\n  query OpalLineLocations($first: Int!) { locations { nodes { id } } }`'), 'OpalLineLocations')
  // Anonymous documents still get a stable, attributable label.
  assert.equal(operationNameOf('query($q: String!) { orders(first: 2, query: $q) { edges { node { id } } } }'), 'query (anonymous)')
  assert.equal(operationNameOf('mutation($input: OrderInput!) { orderUpdate(input: $input) { order { id } } }'), 'mutation (anonymous)')
  assert.equal(operationNameOf('{ __typename }'), 'anonymous')
  // …and a caller-supplied label is used when the document declares nothing.
  assert.equal(operationNameOf('{ __typename }', 'fetchOrderById'), 'fetchOrderById')
  // (Callers that always know their own name pass it around the helper:
  // `operation ?? operationNameOf(query)` in shopifyDataEnhance.)
})

test('describeGraphQLErrors keeps the message, the field path and the code', () => {
  const described = describeGraphQLErrors([
    { message: "Field 'ordersCount' doesn't exist on type 'Customer'", path: ['customer', 'ordersCount'], extensions: { code: 'undefinedField' } },
    { message: 'Throttled' },
    { extensions: { code: 'THROTTLED' } },
  ])
  assert.equal(described.length, 3)
  assert.deepEqual(described[0], {
    message: "Field 'ordersCount' doesn't exist on type 'Customer'",
    path: 'customer.ordersCount',
    code: 'undefinedField',
  })
  assert.deepEqual(described[1], { message: 'Throttled' })
  assert.deepEqual(described[2], { message: 'GraphQL error', code: 'THROTTLED' })
  // A non-array / empty errors value never produces a log line.
  assert.deepEqual(describeGraphQLErrors(undefined), [])
  assert.deepEqual(describeGraphQLErrors([]), [])
  assert.deepEqual(describeGraphQLErrors('nope'), [])
})

test('logGraphQLErrors warns once per non-empty errors[] with operation + path', () => {
  const empty = captureWarns(() => logGraphQLErrors('fetchCustomerById', []))
  assert.deepEqual(empty.result, [])
  assert.equal(empty.warns.length, 0, 'an empty errors[] is not worth a warning')

  const logged = captureWarns(() =>
    logGraphQLErrors(
      'fetchCustomerById',
      [{ message: "Field 'totalSpent' doesn't exist", path: ['customer', 'totalSpent'] }],
      { status: 200 },
    ),
  )
  assert.equal(logged.warns.length, 1, 'a non-empty errors[] must be logged')
  const [payload, message] = logged.warns[0].args as [Record<string, unknown>, string]
  assert.match(String(message), /200 with errors\[\]/)
  assert.equal(payload.operation, 'fetchCustomerById')
  assert.equal(payload.status, 200)
  assert.deepEqual(payload.graphqlErrors, [{ message: "Field 'totalSpent' doesn't exist", path: 'customer.totalSpent' }])
  assert.equal(logged.result.length, 1, 'the caller sees exactly what was logged')
})

test('readGraphQLData refuses partial data when errors[] is present (no clobbering)', () => {
  const partial = {
    data: { customer: { id: 'gid://shopify/Customer/1', numberOfOrders: '0', amountSpent: null } },
    errors: [{ message: "Field 'amountSpent' doesn't exist", path: ['customer', 'amountSpent'] }],
  }

  const { result, warns } = captureWarns(() => readGraphQLData(partial, 'fetchCustomerById'))
  assert.equal(result, null, 'a payload with errors[] must never reach a merge as data')
  assert.equal(warns.length, 1, '…and the refusal is logged, not silent')

  // Without errors[] the data comes back untouched.
  const clean = { data: { customer: { numberOfOrders: '12' } } }
  assert.deepEqual(readGraphQLData(clean, 'fetchCustomerById'), clean.data)

  // Missing/empty payloads are null too — never `undefined` and never `{}`.
  assert.equal(readGraphQLData(undefined, 'fetchCustomerById'), null)
  assert.equal(readGraphQLData({}, 'fetchCustomerById'), null)
  assert.equal(readGraphQLData({ data: null }, 'fetchCustomerById'), null)
  // An empty errors[] alongside data is not an error.
  assert.deepEqual(readGraphQLData({ data: { ok: 1 }, errors: [] }, 'fetchCustomerById'), { ok: 1 })
})

/** Every `.ts` source file under backend/src (tests excluded). */
function sourceFiles(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) out.push(...sourceFiles(full))
    else if (full.endsWith('.ts') && !full.endsWith('.test.ts')) out.push(full)
  }
  return out
}

test('order search watermarks use an inclusive >= bound', () => {
  // API 2026-10 tightened `updated_at:>` / `created_at:>` to exclude the bound
  // instant, so a watermark reused from the previous run silently skipped every
  // order updated within that same second. The reconcile sweep must keep the
  // inclusive form (`>=`) and rely on its own ID de-duplication instead.
  const literals = sourceFiles(join(__dirname, '..')).flatMap((file) =>
    [...readFileSync(file, 'utf8').matchAll(/`([^`]*)`/gs)].map((m) => m[1]),
  )

  const exclusive = literals.filter((doc) => /(updated_at|created_at):>(?!=)/.test(doc))
  assert.deepEqual(exclusive, [], 'no GraphQL search filter may use an exclusive :> bound')

  const timeFilters = literals.filter((doc) => /(updated_at|created_at):/.test(doc))
  assert.ok(timeFilters.length >= 1, 'the reconcile sweep still builds a timestamp filter')
  assert.ok(
    timeFilters.some((doc) => doc.includes('updated_at:>=')),
    'and that watermark is the inclusive `updated_at:>=` form',
  )
})
