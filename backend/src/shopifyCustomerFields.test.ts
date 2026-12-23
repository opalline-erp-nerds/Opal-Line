import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'

import { parseMoney, parseUnsignedInt64 } from './shopifyDataEnhance'

/**
 * Admin GraphQL `2026-10` schema compliance for the customer documents.
 *
 * `Customer.ordersCount` and `Customer.totalSpent` were removed in favour of
 * `numberOfOrders` (an `UnsignedInt64`, delivered as a STRING) and
 * `amountSpent { amount currencyCode }`. Because Shopify rejects a document
 * with an unknown field outright, ONE stale selection blanked the whole
 * customer fetch: enrichment reported `failed` on every run and the only trace
 * was a repeated `Field 'ordersCount' doesn't exist` in the server log.
 *
 * These tests read the real source (queries are inline template literals, so
 * there is no fixture to drift from) and pin both the query text and the
 * parsers that have to accept either scalar shape.
 */

const SRC = join(__dirname)

function sourceFiles(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) out.push(...sourceFiles(full))
    else if (full.endsWith('.ts') && !full.endsWith('.test.ts')) out.push(full)
  }
  return out
}

/** Every template literal in the file — the shape the GraphQL documents live in. */
function templateLiterals(source: string): string[] {
  return [...source.matchAll(/`([^`]*)`/gs)].map((m) => m[1])
}

const files = sourceFiles(SRC)
const allLiterals = files.flatMap((file) => templateLiterals(readFileSync(file, 'utf8')))

test('every Customer GraphQL document uses numberOfOrders + amountSpent', () => {
  const customerDocs = allLiterals.filter((q) => /on Customer \{|customers\(first/.test(q))
  assert.ok(customerDocs.length >= 2, `expected the node(id:) and customers(query:) documents, found ${customerDocs.length}`)

  for (const doc of customerDocs) {
    assert.match(doc, /\bnumberOfOrders\b/, 'numberOfOrders replaced ordersCount')
    assert.match(doc, /amountSpent \{\s*amount\s+currencyCode\s*\}/, 'amountSpent { amount currencyCode } replaced totalSpent')
    assert.doesNotMatch(doc, /\bordersCount\b/, 'ordersCount no longer exists on Customer in 2026-10')
    assert.doesNotMatch(doc, /\btotalSpent\b/, 'totalSpent no longer exists on Customer in 2026-10')
  }
})

test('no GraphQL document anywhere in backend/src still selects the removed fields', () => {
  const offenders: string[] = []
  for (const doc of allLiterals) {
    if (!/^\s*(#graphql|query\b|mutation\b|subscription\b)/.test(doc)) continue
    if (/\bordersCount\b/.test(doc)) offenders.push(`ordersCount in: ${doc.slice(0, 90)}`)
    if (/\btotalSpent\b/.test(doc)) offenders.push(`totalSpent in: ${doc.slice(0, 90)}`)
  }
  assert.deepEqual(offenders, [])
})

test('the customer fetch runs every payload through the errors[] refusal', () => {
  const source = readFileSync(join(SRC, 'shopifyDataEnhance.ts'), 'utf8')
  // A 200 + errors[] must yield null (logged, never partial data) so the
  // enrichment loop skips the row instead of merging a half-empty customer.
  assert.match(source, /return readGraphQLData<T>\(json, op/, 'errors[] go through readGraphQLData')
  assert.match(source, /'fetchCustomerById'/, 'the log line names the operation')
  assert.match(source, /'fetchCustomerBySearch'/, 'the log line names the operation')
  assert.match(source, /'fetchOrderById'/, 'the log line names the operation')
})

test('numberOfOrders parses as UnsignedInt64 whether Shopify sends a string or a number', () => {
  assert.equal(parseUnsignedInt64('12'), 12, 'GraphQL returns UnsignedInt64 as a string')
  assert.equal(parseUnsignedInt64(12), 12, '…and older payloads as a number')
  assert.equal(parseUnsignedInt64('0'), 0, 'a genuine zero is still a zero')
  assert.equal(parseUnsignedInt64(0), 0)
  assert.equal(parseUnsignedInt64(' 42 '), 42, 'padding is tolerated')
  assert.equal(parseUnsignedInt64('9007199254740991'), 9007199254740991)

  // Absent / garbage is NOT a zero: the caller must be able to tell the
  // difference so a missing field never reads as "this customer has 0 orders".
  assert.equal(parseUnsignedInt64(null), null)
  assert.equal(parseUnsignedInt64(undefined), null)
  assert.equal(parseUnsignedInt64(''), null)
  assert.equal(parseUnsignedInt64('   '), null)
  assert.equal(parseUnsignedInt64('twelve'), null)
  assert.equal(parseUnsignedInt64('-3'), null)
  assert.equal(parseUnsignedInt64(NaN), null)
  assert.equal(parseUnsignedInt64(Infinity), null)
  assert.equal(parseUnsignedInt64({}), null)

  // …and the documented fallbacks the mappers use stay explicit.
  assert.equal(parseUnsignedInt64(null) ?? 0, 0)
})

test('amountSpent parses to an amount, and missing money never reads as 0.0', () => {
  assert.deepEqual(parseMoney({ amount: '1234.50', currencyCode: 'INR' }), { amount: '1234.50', currencyCode: 'INR' })
  assert.deepEqual(parseMoney({ amount: '0.00', currencyCode: 'USD' }), { amount: '0.00', currencyCode: 'USD' }, 'a real zero keeps its shape')
  assert.deepEqual(parseMoney('12.5'), { amount: '12.5', currencyCode: '' }, 'a bare amount string still parses')
  assert.deepEqual(parseMoney(12.5), { amount: '12.5', currencyCode: '' })

  assert.equal(parseMoney(null), null)
  assert.equal(parseMoney(undefined), null)
  assert.equal(parseMoney(''), null)
  assert.equal(parseMoney({}), null, 'no amount field at all')
  assert.equal(parseMoney({ amount: null, currencyCode: 'INR' }), null)
  assert.equal(parseMoney({ amount: 'not-a-number', currencyCode: 'INR' }), null)
  assert.equal(parseMoney('   '), null)

  assert.equal(parseMoney(null)?.amount ?? '0.0', '0.0', 'the documented fallback, chosen explicitly')
})
