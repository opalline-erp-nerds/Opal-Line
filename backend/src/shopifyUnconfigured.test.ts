import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { before, describe, test } from 'node:test'

// Shopify unconfigured: every read-only endpoint a mount-time page load hits
// must answer 200 with a safe empty payload (`configured: false`), never 503 —
// a 503 on /shopify/price or /shopify/compare produced console errors and
// failed e2e/ui.spec.ts in the desktop-e2e-gate runner.
//
// Blank credentials are set BEFORE anything imports config/db, so dotenv can
// never fill them from backend/.env, and no database is touched.
process.env.DATABASE_URL = ''
process.env.SHOPIFY_STORE_URL = ''
process.env.SHOPIFY_ACCESS_TOKEN = ''
process.env.SHOPIFY_API_VERSION = '2026-10'

let isConfigured: (typeof import('./config'))['isConfigured']
let compareProductsWithShopify: (typeof import('./syncCompare'))['compareProductsWithShopify']

before(async () => {
  ;({ isConfigured } = await import('./config'))
  ;({ compareProductsWithShopify } = await import('./syncCompare'))
})

const indexSource = readFileSync(join(__dirname, 'index.ts'), 'utf8')

describe('Shopify unconfigured — read-only endpoints', () => {
  test('the premise holds: this process has no Shopify credentials', () => {
    assert.equal(isConfigured(), false, 'the store/token are blank in this test')
  })

  test('GET /shopify/price (cachedHandler) answers 200 { configured: false } — never 503', () => {
    // The route handlers are inline in index.ts (which starts a server on
    // import), so the branch itself is pinned structurally and exercised for
    // real by the unconfigured e2e run.
    const start = indexSource.indexOf('function cachedHandler')
    assert.ok(start > 0, 'cachedHandler exists')
    const end = indexSource.indexOf('app.get(', start)
    const handler = indexSource.slice(start, end)
    assert.ok(handler.includes('configured: false'), 'the unconfigured branch returns configured:false')
    assert.ok(handler.includes("res.json({ syncedAt: null, data: [], configured: false })"), 'as a safe empty payload')
    assert.ok(!handler.includes('status(503)'), 'no 503 path for an unconfigured store')
    assert.ok(handler.includes('configured: true'), 'the configured branch still reports configured:true')
  })

  test('GET /shopify/products/compare answers 200 { configured: false } — never 503', () => {
    const start = indexSource.indexOf("app.get('/api/v1/shopify/products/compare'")
    assert.ok(start > 0, 'the compare route exists')
    const end = indexSource.indexOf('\napp.', start + 10)
    const handler = indexSource.slice(start, end > 0 ? end : start + 1500)
    assert.ok(handler.includes('!result.configured'), 'the unconfigured result short-circuits')
    assert.ok(
      handler.includes('res.json({ ok: true, rows: [], syncedAt: null, configured: false })'),
      'with a 200 empty payload instead of the 503 the generic branch would send',
    )
  })

  test('compareProductsWithShopify() returns the 200-shaped empty result', async () => {
    const result = await compareProductsWithShopify()
    assert.equal(result.ok, true, 'an unconfigured store is not an error for a read')
    assert.equal(result.configured, false, 'the caller learns it must show the unconfigured state')
    assert.deepEqual(result.rows, [])
    assert.equal(result.syncedAt, null)
    assert.equal(result.error, undefined, 'no error message to render as a failure')
  })

  test('every other GET on the mount-time pages is a shell/status read (no live Shopify call)', () => {
    // The four routes in e2e/ui.spec.ts: '/', '/shopify/dashboard',
    // '/shopify/compare', '/shopify/price' call exactly these on mount:
    //   /shopify/status (shell: configured/store/counts/logs — always 200)
    //   /shopify/products/compare (above)
    //   /shopify/products/auto-sync/status (DB settings only)
    //   /shopify/price (cachedHandler, above)
    const statusRoute = indexSource.slice(
      indexSource.indexOf("app.get('/api/v1/shopify/status'"),
      indexSource.indexOf("app.post('/api/v1/shopify/test'"),
    )
    assert.ok(statusRoute.length > 0, 'the status route exists')
    assert.ok(!statusRoute.includes('status(503)'), 'the status shell never 503s')
    assert.ok(statusRoute.includes('configured: isConfigured()'), 'and reports the real configured flag')
  })
})
