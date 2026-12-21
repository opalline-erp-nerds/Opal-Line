import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'

// The shared Shopify HTTP helper: every outbound Admin API call now goes
// through a hard deadline plus bounded, opt-in transient retries. Bare
// `fetch` calls (no timeout, no Retry-After) used to hang or burn their
// attempts in a tight loop.
//
// No database: DATABASE_URL is blanked before anything can import db/client,
// and the Admin API is an in-memory mock.
process.env.DATABASE_URL = ''
process.env.SHOPIFY_STORE_URL = 'https://mock-shopify-http.myshopify.com'
process.env.SHOPIFY_ACCESS_TOKEN = 'shpat_mock_shopify_http'

const MOCK_HOST = 'mock-shopify-http.myshopify.com'
const originalFetch = globalThis.fetch

let shopifyHttpFetch: (typeof import('./shopifyHttp'))['shopifyHttpFetch']
let retryAfterMs: (typeof import('./shopifyHttp'))['retryAfterMs']
let transientRetryDelayMs: (typeof import('./shopifyHttp'))['transientRetryDelayMs']
let FetchTimeoutError: (typeof import('./fetchTimeout'))['FetchTimeoutError']
let readShopifyLoyaltyBalance: (typeof import('../shopifyLoyalty'))['readShopifyLoyaltyBalance']
let orderNameFromShopifyOrderId: (typeof import('../shopifyRefunds'))['orderNameFromShopifyOrderId']

before(async () => {
  ;({ shopifyHttpFetch, retryAfterMs, transientRetryDelayMs } = await import('./shopifyHttp'))
  ;({ FetchTimeoutError } = await import('./fetchTimeout'))
  ;({ readShopifyLoyaltyBalance } = await import('../shopifyLoyalty'))
  ;({ orderNameFromShopifyOrderId } = await import('../shopifyRefunds'))
})

function restore() {
  globalThis.fetch = originalFetch
}

function jsonResponse(status: number, body: unknown = {}, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  })
}

after(restore)

describe('retryAfterMs / transientRetryDelayMs', () => {
  test('Retry-After seconds win, otherwise the delay doubles and is capped', () => {
    assert.equal(retryAfterMs('0'), 0)
    assert.equal(retryAfterMs('2'), 2000)
    assert.equal(retryAfterMs(null), null)
    assert.equal(retryAfterMs('later'), null, 'non-numeric → fall back to backoff')

    const withHeader = jsonResponse(429, {}, { 'retry-after': '3' })
    assert.equal(transientRetryDelayMs(withHeader, 0, 1000), 3000, 'Shopify asked for 3s')
    const plain = jsonResponse(503)
    assert.equal(transientRetryDelayMs(plain, 0, 1000), 1000, 'first retry = base')
    assert.equal(transientRetryDelayMs(plain, 3, 1000), 8000, 'then 2s, 4s, 8s')
    const huge = jsonResponse(429, {}, { 'retry-after': '9999' })
    assert.equal(transientRetryDelayMs(huge, 0, 1000), 10_000, 'capped so one call cannot sleep forever')
  })
})

describe('shopifyHttpFetch', () => {
  test('a stalled request hits the deadline and throws FetchTimeoutError', async () => {
    let calls = 0
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      calls++
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason ?? new Error('aborted')))
      })
    }) as typeof globalThis.fetch

    await assert.rejects(
      () => shopifyHttpFetch(`https://${MOCK_HOST}/admin/api/2026-10/products.json`, {}, { timeoutMs: 25 }),
      (err: unknown) => err instanceof FetchTimeoutError && /timed out/.test((err as Error).message),
      'a hung Shopify call must fail loudly instead of hanging the caller',
    )
    assert.equal(calls, 1, 'a timeout is not replayed unless the caller opts in')
    restore()
  })

  test('429 is retried and honours Retry-After', async () => {
    let calls = 0
    const sleeps: number[] = []
    globalThis.fetch = (async () => {
      calls++
      return calls === 1
        ? jsonResponse(429, { errors: 'throttled' }, { 'retry-after': '0' })
        : jsonResponse(200, { ok: true })
    }) as typeof globalThis.fetch

    const res = await shopifyHttpFetch(`https://${MOCK_HOST}/admin/api/2026-10/products.json`, {}, {
      attempts: 3,
      baseDelayMs: 1,
      sleep: async (ms) => { sleeps.push(ms) },
    })
    assert.equal(res.status, 200, 'the second attempt succeeds')
    assert.equal(calls, 2, 'exactly one retry')
    assert.deepEqual(sleeps, [0], 'the Retry-After header (0s) was used, not the backoff')
    restore()
  })

  test('5xx is retried only when the caller opts in', async () => {
    let optInCalls = 0
    globalThis.fetch = (async () => {
      optInCalls++
      return optInCalls === 1 ? jsonResponse(503) : jsonResponse(200)
    }) as typeof globalThis.fetch

    const retried = await shopifyHttpFetch(`https://${MOCK_HOST}/admin/api/2026-10/products.json`, {}, {
      attempts: 3,
      retry5xx: true,
      baseDelayMs: 1,
      sleep: async () => {},
    })
    assert.equal(retried.status, 200)
    assert.equal(optInCalls, 2, 'idempotent caller retried the 503')
    restore()

    let strictCalls = 0
    globalThis.fetch = (async () => {
      strictCalls++
      return jsonResponse(503)
    }) as typeof globalThis.fetch
    const strict = await shopifyHttpFetch(`https://${MOCK_HOST}/admin/api/2026-10/products.json`, {}, {
      attempts: 3,
      baseDelayMs: 1,
      sleep: async () => {},
    })
    assert.equal(strict.status, 503, 'a create must see the answer, not a replayed request')
    assert.equal(strictCalls, 1, 'no retry without opt-in')
    restore()
  })

  test('4xx answers are never retried', async () => {
    let calls = 0
    globalThis.fetch = (async () => {
      calls++
      return jsonResponse(422, { errors: 'validation failed' })
    }) as typeof globalThis.fetch

    const res = await shopifyHttpFetch(`https://${MOCK_HOST}/admin/api/2026-10/variants/1.json`, {}, {
      attempts: 3,
      retry5xx: true,
      sleep: async () => {},
    })
    assert.equal(res.status, 422, "Shopify's verdict is returned as-is")
    assert.equal(calls, 1)
    restore()
  })

  test('transport errors retry only when replay is safe', async () => {
    let attempts = 0
    globalThis.fetch = (async () => {
      attempts++
      if (attempts === 1) throw new TypeError('fetch failed')
      return jsonResponse(200)
    }) as typeof globalThis.fetch

    const safe = await shopifyHttpFetch(`https://${MOCK_HOST}/admin/api/2026-10/orders.json`, {}, {
      attempts: 3,
      retryNetwork: true,
      baseDelayMs: 1,
      sleep: async () => {},
    })
    assert.equal(safe.status, 200)
    assert.equal(attempts, 2, 'a read may be replayed after a dropped connection')
    restore()

    attempts = 0
    globalThis.fetch = (async () => {
      attempts++
      throw new TypeError('fetch failed')
    }) as typeof globalThis.fetch
    await assert.rejects(
      () => shopifyHttpFetch(`https://${MOCK_HOST}/admin/api/2026-10/draft_orders.json`, {}, {
        attempts: 3,
        baseDelayMs: 1,
        sleep: async () => {},
      }),
      /fetch failed/,
      'a create surfaces the failure instead of risking a duplicate',
    )
    assert.equal(attempts, 1, 'no replay without opt-in')
    restore()
  })
})

describe('call sites', () => {
  test('readShopifyLoyaltyBalance survives a 429 (Retry-After) and then succeeds', async () => {
    let calls = 0
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
      assert.equal(new URL(url).hostname, MOCK_HOST, 'the call goes to the configured store')
      calls++
      return calls === 1
        ? jsonResponse(429, { errors: 'throttled' }, { 'retry-after': '0' })
        : jsonResponse(200, { metafields: [{ key: 'loyalty_points', value: '120' }] })
    }) as typeof globalThis.fetch

    try {
      const result = await readShopifyLoyaltyBalance('gid://shopify/Customer/1')
      assert.deepEqual(result, { ok: true, value: 120 }, 'the retry is invisible to the caller')
      assert.equal(calls, 2)
    } finally {
      restore()
    }
  })

  test('orderNameFromShopifyOrderId retries a 5xx before giving up', async () => {
    let calls = 0
    globalThis.fetch = (async () => {
      calls++
      return calls === 1 ? jsonResponse(502) : jsonResponse(200, { order: { name: '#4321' } })
    }) as typeof globalThis.fetch

    try {
      const name = await orderNameFromShopifyOrderId(777001)
      assert.equal(name, '#4321')
      assert.equal(calls, 2, 'the lookup recovered from the first 5xx')
    } finally {
      restore()
    }
  })
})
