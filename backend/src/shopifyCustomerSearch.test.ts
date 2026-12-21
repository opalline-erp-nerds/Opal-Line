import assert from 'node:assert/strict'
import { before, describe, test } from 'node:test'

// Customer push verification (P1-11): `customers/search.json` is a FUZZY
// search, so `customers[0]` is only a candidate — adopting it blindly attached
// ERP data to the wrong Shopify customer. Every candidate must prove it holds
// the identity we searched with.
//
// No database (DATABASE_URL blanked before anything imports db/client) and no
// network: the Admin API is an in-memory mock.
process.env.DATABASE_URL = ''
process.env.SHOPIFY_STORE_URL = 'https://mock-customer-search.myshopify.com'
process.env.SHOPIFY_ACCESS_TOKEN = 'shpat_mock_customer_search'

const MOCK_HOST = 'mock-customer-search.myshopify.com'
const originalFetch = globalThis.fetch

let customerSearchCandidateMatches: (typeof import('./shopify'))['customerSearchCandidateMatches']
let resolveShopifyCustomerId: (typeof import('./shopify'))['resolveShopifyCustomerId']

before(async () => {
  ;({ customerSearchCandidateMatches, resolveShopifyCustomerId } = await import('./shopify'))
})

describe('customerSearchCandidateMatches', () => {
  test('the candidate must carry the email we searched with', () => {
    assert.equal(customerSearchCandidateMatches({ email: 'Target@Example.com' }, { email: 'target@example.com' }), true, 'case-insensitive')
    assert.equal(customerSearchCandidateMatches({ email: ' other@example.com ' }, { email: 'other@example.com' }), true, 'trimmed')
    assert.equal(customerSearchCandidateMatches({ email: 'someone.else@example.com' }, { email: 'target@example.com' }), false, 'a fuzzy hit is rejected')
    assert.equal(customerSearchCandidateMatches({}, { email: 'target@example.com' }), false, 'no email on the candidate proves nothing')
  })

  test('a phone search compares digit-normalised values', () => {
    assert.equal(customerSearchCandidateMatches({ phone: '+91 98765 43210' }, { phone: '9876543210' }), true)
    assert.equal(customerSearchCandidateMatches({ phone: '98765-43210' }, { email: undefined, phone: '9876543210' }), true)
    assert.equal(customerSearchCandidateMatches({ phone: '11111 22222' }, { phone: '9876543210' }), false)
    assert.equal(customerSearchCandidateMatches({}, { phone: '9876543210' }), false)
  })

  test('with no identity to check there is never a match', () => {
    assert.equal(customerSearchCandidateMatches({ email: 'a@b.com' }, {}), false)
    assert.equal(customerSearchCandidateMatches({}, {}), false)
  })
})

describe('resolveShopifyCustomerId', () => {
  test('an unverified candidate is not adopted — a customer is created instead', async () => {
    const calls: string[] = []
    let created = 0
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
      assert.equal(url.hostname, MOCK_HOST, 'the call goes to the configured store')
      const method = (init?.method ?? 'GET').toUpperCase()
      calls.push(`${method} ${url.pathname}`)
      if (url.pathname.includes('/customers/search.json')) {
        assert.ok(url.searchParams.get('fields')?.includes('email'), 'the search asks for the fields it verifies')
        // A fuzzy hit that does NOT hold the searched identity.
        return new Response(JSON.stringify({ customers: [{ id: 111, email: 'someone.else@example.com' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (method === 'POST' && url.pathname.endsWith('/customers.json')) {
        created++
        return new Response(JSON.stringify({ customer: { id: 222 } }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      throw new Error(`mock: unexpected call ${method} ${url.pathname}`)
    }) as typeof globalThis.fetch

    try {
      const id = await resolveShopifyCustomerId({ email: 'target@example.com', name: 'Target Person' })
      assert.equal(created, 1, 'a customer was created rather than mis-attached')
      assert.equal(id, '222', 'the CREATED id is returned')
      assert.ok(!calls.some((c) => c.includes('111')), 'the unverified candidate was never returned')
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  test('a verified candidate is adopted without creating anything', async () => {
    let searches = 0
    let created = 0
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
      const method = (init?.method ?? 'GET').toUpperCase()
      if (url.pathname.includes('/customers/search.json')) {
        searches++
        return new Response(JSON.stringify({ customers: [{ id: 333, email: 'verified@example.com' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (method === 'POST' && url.pathname.endsWith('/customers.json')) {
        created++
        return new Response(JSON.stringify({ customer: { id: 999 } }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      throw new Error(`mock: unexpected call ${method} ${url.pathname}`)
    }) as typeof globalThis.fetch

    try {
      const id = await resolveShopifyCustomerId({ email: 'verified@example.com' })
      assert.equal(id, '333', 'the matching candidate is adopted')
      assert.equal(searches, 1)
      assert.equal(created, 0, 'no duplicate customer is created for a verified match')
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  test('a phone search verifies against the phone digits', async () => {
    let created = 0
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
      const method = (init?.method ?? 'GET').toUpperCase()
      if (url.pathname.includes('/customers/search.json')) {
        // Fuzzy phone hit with a DIFFERENT number → rejected.
        return new Response(JSON.stringify({ customers: [{ id: 444, phone: '11111 22222' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (method === 'POST' && url.pathname.endsWith('/customers.json')) {
        created++
        return new Response(JSON.stringify({ customer: { id: 555 } }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      throw new Error(`mock: unexpected call ${method} ${url.pathname}`)
    }) as typeof globalThis.fetch

    try {
      const id = await resolveShopifyCustomerId({ phone: '+91 98765 43210' })
      assert.equal(created, 1, 'the mismatched phone hit is not adopted')
      assert.equal(id, '555')
    } finally {
      globalThis.fetch = originalFetch
    }
  })
})
