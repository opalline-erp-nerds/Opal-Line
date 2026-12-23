import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { before, describe, test } from 'node:test'
import { logger } from './logger'

// [P2-10] Shopify's `X-Shopify-Shop-Api-Call-Limit: used/bucket` header is the
// only warning you get before a 429. Nothing read it, so a sync could walk
// straight into throttling with no trace in the logs.
//
// No database and no store: the policy is pure, and the one integration case
// runs the shared HTTP helper against an in-memory fetch.
process.env.DATABASE_URL = ''
process.env.SHOPIFY_STORE_URL = ''
process.env.SHOPIFY_ACCESS_TOKEN = ''

let parseShopifyCallLimit: (typeof import('./shopifyCallLimit'))['parseShopifyCallLimit']
let callLimitNearThrottle: (typeof import('./shopifyCallLimit'))['callLimitNearThrottle']
let noteShopifyCallLimit: (typeof import('./shopifyCallLimit'))['noteShopifyCallLimit']
let resetShopifyCallLimitWarnings: (typeof import('./shopifyCallLimit'))['resetShopifyCallLimitWarnings']
let shopifyHttpFetch: (typeof import('./lib/shopifyHttp'))['shopifyHttpFetch']

before(async () => {
  ;({
    parseShopifyCallLimit,
    callLimitNearThrottle,
    noteShopifyCallLimit,
    resetShopifyCallLimitWarnings,
  } = await import('./shopifyCallLimit'))
  ;({ shopifyHttpFetch } = await import('./lib/shopifyHttp'))
})

/** Run `fn` with `logger.warn` captured, always restoring the original. */
function captureWarns<T>(fn: () => T | Promise<T>): Promise<{ result: T; warns: unknown[][] }> {
  const warns: unknown[][] = []
  const original = logger.warn
  const patched = (...args: unknown[]) => {
    warns.push(args)
  }
  const target = logger as unknown as { warn: unknown }
  const descriptor = Object.getOwnPropertyDescriptor(target, 'warn')
  Object.defineProperty(target, 'warn', { ...descriptor, value: patched, writable: true, configurable: true })
  return Promise.resolve()
    .then(fn)
    .then((result) => ({ result, warns }))
    .finally(() => {
      if (descriptor) {
        Object.defineProperty(target, 'warn', { ...descriptor, value: original, writable: true, configurable: true })
      } else {
        delete (target as { warn?: unknown }).warn
      }
    })
}

describe('parseShopifyCallLimit', () => {
  test('reads the used/bucket pair Shopify sends', () => {
    assert.deepEqual(parseShopifyCallLimit('32/40'), { used: 32, bucket: 40 })
    assert.deepEqual(parseShopifyCallLimit('0/40'), { used: 0, bucket: 40 })
    assert.deepEqual(parseShopifyCallLimit(' 7/40 '), { used: 7, bucket: 40 })
  })

  test('missing or malformed headers are ignored, never thrown on', () => {
    assert.equal(parseShopifyCallLimit(null), null)
    assert.equal(parseShopifyCallLimit(undefined), null)
    assert.equal(parseShopifyCallLimit(''), null)
    assert.equal(parseShopifyCallLimit('throttled'), null)
    assert.equal(parseShopifyCallLimit('32'), null, 'a bare number is not a bucket')
    assert.equal(parseShopifyCallLimit('32/'), null)
    assert.equal(parseShopifyCallLimit('32/0'), null, 'a zero bucket would divide by zero')
    assert.equal(parseShopifyCallLimit('-1/40'), null)
  })
})

describe('callLimitNearThrottle', () => {
  test('warns at exactly 80% (32/40) and stays quiet below it', () => {
    assert.equal(callLimitNearThrottle({ used: 32, bucket: 40 }), true, '>= 32/40 is the threshold')
    assert.equal(callLimitNearThrottle({ used: 31, bucket: 40 }), false)
    assert.equal(callLimitNearThrottle({ used: 39, bucket: 40 }), true)
    assert.equal(callLimitNearThrottle({ used: 8, bucket: 40 }), false)
    assert.equal(callLimitNearThrottle(null), false)
  })
})

describe('noteShopifyCallLimit', () => {
  test('emits one rate-limited warn when the bucket crosses 80%', () => {
    resetShopifyCallLimitWarnings()
    const first = captureWarns(() => noteShopifyCallLimit('35/40'))
    return first.then(({ result, warns }) => {
      assert.equal(result, true, 'the warning was emitted')
      assert.equal(warns.length, 1)
      const [payload, message] = warns[0] as [Record<string, unknown>, string]
      assert.equal(payload.used, 35)
      assert.equal(payload.bucket, 40)
      assert.equal(payload.utilization, '88%')
      assert.match(String(message), /80% full/, 'the message names the risk')

      // Same reading again inside the window → no second line of noise.
      const second = captureWarns(() => noteShopifyCallLimit('35/40'))
      return second.then((again) => {
        assert.equal(again.result, false, 'rate-limited')
        assert.equal(again.warns.length, 0)

        // A WORSE reading is new information and does warn.
        const worse = captureWarns(() => noteShopifyCallLimit('39/40'))
        return worse.then((w) => {
          assert.equal(w.result, true)
          assert.equal(warns.length + w.warns.length, 2)
          resetShopifyCallLimitWarnings()
        })
      })
    })
  })

  test('stays silent below the threshold and for unparseable headers', async () => {
    resetShopifyCallLimitWarnings()
    const below = await captureWarns(() => noteShopifyCallLimit('31/40'))
    assert.equal(below.result, false)
    assert.equal(below.warns.length, 0)

    const missing = await captureWarns(() => noteShopifyCallLimit(null))
    assert.equal(missing.result, false)
    assert.equal(missing.warns.length, 0)
    resetShopifyCallLimitWarnings()
  })
})

describe('shopifyHttpFetch reads the header', () => {
  const originalFetch = globalThis.fetch
  const restore = () => {
    globalThis.fetch = originalFetch
  }

  test('warns on a >= 80% bucket and stays quiet below it', async () => {
    resetShopifyCallLimitWarnings()

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json', 'X-Shopify-Shop-Api-Call-Limit': '36/40' },
      })) as typeof globalThis.fetch
    try {
      const hot = await captureWarns(() => shopifyHttpFetch('https://mock.myshopify.com/admin/api/2026-10/products.json'))
      assert.equal(hot.result.status, 200)
      assert.equal(hot.warns.length, 1, 'a 90% bucket must be visible in the logs')
    } finally {
      restore()
    }

    resetShopifyCallLimitWarnings()
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json', 'X-Shopify-Shop-Api-Call-Limit': '5/40' },
      })) as typeof globalThis.fetch
    try {
      const cool = await captureWarns(() => shopifyHttpFetch('https://mock.myshopify.com/admin/api/2026-10/products.json'))
      assert.equal(cool.result.status, 200)
      assert.equal(cool.warns.length, 0, 'a calm bucket logs nothing')
    } finally {
      restore()
      resetShopifyCallLimitWarnings()
    }
  })
})

test('shopifyFetch (the legacy retry path) inspects the header too', () => {
  const source = readFileSync(join(__dirname, 'shopify.ts'), 'utf8')
  const start = source.indexOf('async function shopifyFetch(')
  assert.ok(start > 0, 'shopifyFetch exists')
  const end = source.indexOf('async function shopifyMutationFetch(', start)
  assert.ok(end > start, 'shopifyMutationFetch bounds the slice')
  const body = source.slice(start, end)
  assert.ok(body.includes('noteShopifyCallLimit('), 'the legacy path reads X-Shopify-Shop-Api-Call-Limit')
  assert.ok(body.includes('x-shopify-shop-api-call-limit'), 'with the exact header name')
})
