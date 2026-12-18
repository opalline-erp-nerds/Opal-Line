import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'

// Shopify cursor pagination: the walk used to stop at SHOPIFY_MAX_PAGES = 5
// (1,250 records) and return whatever it had, so a larger store lost its tail
// with no trace. The cap is now env-tunable (default 100 pages), hard-clamped,
// and hitting it is an EXPLICIT `truncated: true` plus a logged + persisted
// warning. No database and no network: the Admin API is an in-memory mock.
//
// dotenv inside config/db would otherwise point these imports at the real
// shop database; an empty URL keeps db/client from building a client at all.
process.env.DATABASE_URL = ''
process.env.SHOPIFY_STORE_URL = 'https://mock-pagination.myshopify.com'
process.env.SHOPIFY_ACCESS_TOKEN = 'shpat_mock_pagination'

const MOCK_HOST = 'mock-pagination.myshopify.com'

let shopify: typeof import('./shopify')
let constants: typeof import('./constants')

const calls: string[] = []

function pageResponse(items: Array<Record<string, unknown>>, next: string | null): Response {
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (next) headers.link = `<https://${MOCK_HOST}/admin/api/2026-10/products.json?page_info=${next}>; rel="next"`
  return new Response(JSON.stringify({ products: items }), { status: 200, headers })
}

before(async () => {
  constants = await import('./constants')
  shopify = await import('./shopify')
})

after(() => {
  delete process.env.SHOPIFY_MAX_PAGES
})

describe('shopifyMaxPages (env-configurable cap)', () => {
  test('defaults to 100 pages and is hard-clamped', () => {
    assert.equal(constants.shopifyMaxPages({} as NodeJS.ProcessEnv), 100)
    assert.equal(constants.shopifyMaxPages({ SHOPIFY_MAX_PAGES: '7' } as NodeJS.ProcessEnv), 7)
    assert.equal(constants.shopifyMaxPages({ SHOPIFY_MAX_PAGES: '0' } as NodeJS.ProcessEnv), 100, '0/invalid → default')
    assert.equal(constants.shopifyMaxPages({ SHOPIFY_MAX_PAGES: 'abc' } as NodeJS.ProcessEnv), 100)
    assert.equal(
      constants.shopifyMaxPages({ SHOPIFY_MAX_PAGES: '99999' } as NodeJS.ProcessEnv),
      constants.CONSTANTS.SHOPIFY_MAX_PAGES_HARD_CAP,
      'a runaway cursor can never walk past the hard cap',
    )
  })
})

describe('paginateDetailed (multi-page walk)', () => {
  test('walks beyond the old 5-page ceiling without truncation', async () => {
    let pagesServed = 0
    const originalFetch = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
      if (url.hostname !== MOCK_HOST) throw new Error(`unexpected host "${url.hostname}"`)
      calls.push(url.pathname + url.search)
      pagesServed++
      // 7 pages: the old cap of 5 dropped pages 6 and 7 entirely.
      const next = pagesServed < 7 ? `page${pagesServed + 1}` : null
      return pageResponse([{ id: pagesServed, title: `Product ${pagesServed}` }], next)
    }) as typeof globalThis.fetch

    try {
      const result = await shopify.paginateDetailed<any>('products', 'status=active')
      assert.equal(result.truncated, false, '7 pages fit inside the default 100-page cap')
      assert.equal(result.pages, 7)
      assert.equal(result.items.length, 7, 'every page is returned, none dropped')
      assert.deepEqual(
        result.items.map((p) => p.id),
        [1, 2, 3, 4, 5, 6, 7],
        'pages 6 and 7 — previously lost — are present',
      )
      assert.equal(shopify.lastPaginationTruncation(), null, 'a complete walk records no truncation')
      assert.equal(pagesServed, 7)
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  test('hitting a low cap sets truncated: true and records the warning', async () => {
    let pagesServed = 0
    const originalFetch = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
      if (url.hostname !== MOCK_HOST) throw new Error(`unexpected host "${url.hostname}"`)
      pagesServed++
      const next = `page${pagesServed + 1}` // the store always has another page
      return pageResponse([{ id: pagesServed }], next)
    }) as typeof globalThis.fetch

    try {
      const result = await shopify.paginateDetailed<any>('products', 'status=active', 3)
      assert.equal(result.truncated, true, 'the cap, not the store, ended the walk')
      assert.equal(result.pages, 3)
      assert.equal(result.items.length, 3)
      assert.equal(pagesServed, 3, 'no request beyond the cap')

      const recorded = shopify.lastPaginationTruncation()
      assert.ok(recorded, 'the truncation is recorded for logs/tests')
      assert.equal(recorded.resource, 'products')
      assert.equal(recorded.maxPages, 3)
      assert.equal(recorded.items, 3)
      assert.match(recorded.message, /3-page cap/, 'the warning names the cap')
      assert.match(recorded.message, /SHOPIFY_MAX_PAGES/, 'the warning says how to raise it')
      assert.match(recorded.message, /not fetched/, 'the warning states records were dropped')
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  test('a completed walk clears the previous truncation record', async () => {
    const originalFetch = globalThis.fetch
    globalThis.fetch = (async () => pageResponse([{ id: 1 }], null)) as typeof globalThis.fetch
    try {
      const result = await shopify.paginateDetailed<any>('products', '', 3)
      assert.equal(result.truncated, false)
      assert.equal(shopify.lastPaginationTruncation(), null)
    } finally {
      globalThis.fetch = originalFetch
    }
  })
})
