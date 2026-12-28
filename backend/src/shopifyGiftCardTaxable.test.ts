/**
 * Gift cards must be pushed as `taxable: false`.
 *
 * Shopify rejects a gift-card variant that carries `taxable: true` with
 * `422 {"errors":{"taxable":["cannot be applied to gift cards"]}}`, which the
 * dashboard surfaced as a permanently red outbound job: the ERP row says
 * "Rings", the listing says gift card, and every push tripped over the same
 * field. Two defensible defences, both pinned here:
 *
 *   1. proactive — `isGiftCardProduct` decides before the send, from the ERP
 *      row (category / product type / collection) or from the listing we are
 *      about to update, and the variants then go out as an explicit
 *      `taxable: false`. Omitting the key is not enough: Shopify defaults a
 *      NEW variant to taxable:true and keeps an EXISTING one stored as
 *      taxable:true, which it then re-validates and rejects.
 *   2. resilient — `sendProductPayloadWithTaxableFallback` answers the exact
 *      422 by re-sending the payload once with `taxable: false` on every
 *      variant, covering the already-imported gift card whose ERP category was
 *      edited away.
 *
 * Neither half may cost a normal jewellery product its `taxable: true`, and
 * neither may turn an unrelated 422 into a blind resend that hides the real
 * cause — nor resend a body that could not change anything.
 *
 * No network and no database: DATABASE_URL is cleared before ./shopify loads.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { before, describe, test } from 'node:test'
import 'dotenv/config'
import type { LocalProductForPush } from './shopify'

process.env.SHOPIFY_STORE_URL = 'https://opal-line-giftcard-test.myshopify.com'
process.env.SHOPIFY_ACCESS_TOKEN = 'shpat_test_token'
delete process.env.DATABASE_URL

let shopify: typeof import('./shopify')

before(async () => {
  shopify = await import('./shopify')
})

/** The literal answer that motivated the fix. */
const GIFT_CARD_422 = '{"errors":{"taxable":["cannot be applied to gift cards"]}}'

function respond(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

/** A product payload shaped like the real create/update bodies. */
function payload(overrides: { taxable?: boolean; giftCard?: boolean } = {}): Record<string, unknown> {
  const variant: Record<string, unknown> = { option1: '925', sku: 'RING-925', price: '9250.00' }
  if (overrides.taxable !== undefined) variant.taxable = overrides.taxable
  return {
    product: {
      title: overrides.giftCard ? 'Gift Card' : 'Silver Ring',
      product_type: overrides.giftCard ? 'Gift Cards' : 'Rings',
      variants: [variant],
    },
  }
}

describe('isGiftCardProduct — the proactive check', () => {
  const neutral = { category: 'Rings', productType: 'Rings', collection: 'Home page' }

  test('an ERP category of "Gift Cards" identifies the product', () => {
    assert.equal(shopify.isGiftCardProduct({ ...neutral, category: 'Gift Cards' }), true)
  })

  test('an ERP product type identifies it, in any casing or spacing', () => {
    assert.equal(shopify.isGiftCardProduct({ ...neutral, productType: 'gift card' }), true)
    assert.equal(shopify.isGiftCardProduct({ ...neutral, productType: 'Gift-Card' }), true)
    assert.equal(shopify.isGiftCardProduct({ ...neutral, productType: 'Gift Cards' }), true)
  })

  test('the collection identifies it, because that is what becomes product_type', () => {
    assert.equal(shopify.isGiftCardProduct({ ...neutral, collection: 'Gift Cards' }), true)
  })

  test('the listing identifies it when the ERP row no longer does', () => {
    // The already-imported gift card whose ERP category was edited to "Rings".
    assert.equal(shopify.isGiftCardProduct(neutral, { gift_card: true, product_type: 'Rings' }), true)
    assert.equal(shopify.isGiftCardProduct(neutral, { gift_card: false, product_type: 'Gift Cards' }), true)
  })

  test('a jewellery product is never mistaken for one', () => {
    assert.equal(shopify.isGiftCardProduct(neutral), false)
    assert.equal(shopify.isGiftCardProduct(neutral, null), false)
    assert.equal(shopify.isGiftCardProduct(neutral, { gift_card: false, product_type: 'Rings' }), false)
    // "Gift" alone (a collection called "Gift Range") is not a gift card.
    assert.equal(shopify.isGiftCardProduct({ ...neutral, category: 'Gift Range' }), false)
  })
})

describe('isGiftCardTaxableRejection — recognising the 422', () => {
  test('the exact reported body is recognised', () => {
    assert.equal(shopify.isGiftCardTaxableRejection(422, GIFT_CARD_422), true)
    assert.equal(
      shopify.isGiftCardTaxableRejection(422, '{"errors":{"taxable":["cannot be applied to gift cards"]}}'),
      true,
    )
  })

  test('only a 422 counts', () => {
    assert.equal(shopify.isGiftCardTaxableRejection(400, GIFT_CARD_422), false)
    assert.equal(shopify.isGiftCardTaxableRejection(500, GIFT_CARD_422), false)
    assert.equal(shopify.isGiftCardTaxableRejection(200, GIFT_CARD_422), false)
  })

  test('both halves must be present, so an unrelated 422 keeps its own cause', () => {
    assert.equal(shopify.isGiftCardTaxableRejection(422, '{"errors":{"taxable":["is invalid"]}}'), false)
    assert.equal(shopify.isGiftCardTaxableRejection(422, '{"errors":{"base":["cannot be applied to gift cards"]}}'), false)
    assert.equal(
      shopify.isGiftCardTaxableRejection(422, '{"errors":{"price":["exceeds the $10,000 USD variant cap"]}}'),
      false,
      'the price-cap 422 must never be retried away',
    )
    assert.equal(shopify.isGiftCardTaxableRejection(422, ''), false)
  })
})

describe('giftCardRetryPayload — what the retry sends', () => {
  test('sets taxable:false on every variant and leaves the rest byte-identical', () => {
    const before = payload({ taxable: true })
    const after = shopify.giftCardRetryPayload(before)

    const variants = (after.product as { variants: Array<Record<string, unknown>> }).variants
    assert.equal(variants.length, 1)
    assert.equal(variants[0].taxable, false, 'the retry states the only value Shopify accepts')
    assert.deepEqual(
      { ...variants[0] },
      { option1: '925', sku: 'RING-925', price: '9250.00', taxable: false },
      'nothing else about the variant changed',
    )
    const product = after.product as Record<string, unknown>
    assert.equal(product.title, 'Silver Ring')
    assert.equal(product.product_type, 'Rings')
    assert.equal(
      (before.product as { variants: Array<Record<string, unknown>> }).variants[0].taxable,
      true,
      'the original is untouched',
    )
  })

  test('a payload whose variants omitted taxable gets it added as false', () => {
    // The listing still STORES taxable:true — omitting the key again would
    // resend a byte-identical body and fail the same way.
    const after = shopify.giftCardRetryPayload(payload({ giftCard: true }))
    const variants = (after.product as { variants: Array<Record<string, unknown>> }).variants
    assert.equal(variants[0].taxable, false)
  })

  test('a payload with no variants is returned unchanged, by reference', () => {
    const body = { product: { title: 'Silver Ring' } }
    assert.equal(shopify.giftCardRetryPayload(body), body, 'identity says "nothing to correct"')
  })

  test('a payload whose variants are already all false is returned unchanged, by reference', () => {
    // The never-resend-twice guarantee: if attempt 1 already sent the correct
    // value and Shopify still rejected it, a resend could only repeat it.
    const body = payload({ taxable: false })
    assert.equal(shopify.giftCardRetryPayload(body), body, 'identity says "nothing to correct"')
  })
})

describe('sendProductPayloadWithTaxableFallback — the resilient retry', () => {
  test('a non-gift-card payload still sends taxable and is not resent', async () => {
    const sent: Array<Record<string, unknown>> = []
    const result = await shopify.sendProductPayloadWithTaxableFallback(
      async (p) => {
        sent.push(p)
        return respond(200, { product: { id: 1 } })
      },
      payload({ taxable: true }),
    )

    assert.equal(result.ok, true)
    assert.equal(result.status, 200)
    assert.equal(result.retriedGiftCard, false)
    assert.equal(sent.length, 1, 'a healthy push is sent exactly once')
    const variants = (sent[0].product as { variants: Array<Record<string, unknown>> }).variants
    assert.equal(variants[0].taxable, true, 'the normal jewellery product keeps taxable')
    assert.deepEqual(await result.response.json(), { product: { id: 1 } }, 'the body is still readable on success')
  })

  test('the exact gift-card 422 is answered by one clean resend at taxable:false', async () => {
    const sent: Array<Record<string, unknown>> = []
    const result = await shopify.sendProductPayloadWithTaxableFallback(
      async (p) => {
        sent.push(p)
        // First call: the reported failure. Second: the corrected payload.
        if (sent.length === 1) return new Response(GIFT_CARD_422, { status: 422 })
        return respond(200, { product: { id: 7 } })
      },
      payload({ taxable: true, giftCard: true }),
    )

    assert.equal(result.ok, true, 'the retry succeeded')
    assert.equal(result.status, 200)
    assert.equal(result.retriedGiftCard, true, 'the caller can see the fallback fired')
    assert.equal(sent.length, 2, 'exactly one retry — never a loop')

    const first = (sent[0].product as { variants: Array<Record<string, unknown>> }).variants
    const second = (sent[1].product as { variants: Array<Record<string, unknown>> }).variants
    assert.equal(first[0].taxable, true, 'the first attempt carried the offending value')
    assert.equal(second[0].taxable, false, 'the retry states the only value Shopify accepts')
    assert.deepEqual(
      { ...second[0] },
      { option1: '925', sku: 'RING-925', price: '9250.00', taxable: false },
      'only taxable changed — every other field survives',
    )
    assert.equal((sent[1].product as Record<string, unknown>).title, 'Gift Card', 'the product body is intact')
  })

  test('a 422 that is not the gift-card rule is reported, never resent', async () => {
    let calls = 0
    const result = await shopify.sendProductPayloadWithTaxableFallback(
      async () => {
        calls++
        return new Response('{"errors":{"price":["exceeds the $10,000 USD variant cap"]}}', { status: 422 })
      },
      payload({ taxable: true }),
    )

    assert.equal(result.ok, false)
    assert.equal(result.status, 422)
    assert.equal(result.retriedGiftCard, false)
    assert.equal(calls, 1, 'an unrelated 422 must not be retried away')
    assert.match(result.text, /price/, 'the real cause survives into the error message')
  })

  test('a payload that already omitted taxable is retried with taxable:false to clear the stored value', async () => {
    const sent: Array<Record<string, unknown>> = []
    const result = await shopify.sendProductPayloadWithTaxableFallback(
      async (p) => {
        sent.push(p)
        if (sent.length === 1) return new Response(GIFT_CARD_422, { status: 422 })
        return respond(200, { product: { id: 7 } })
      },
      payload({ giftCard: true }), // the proactive half: no `taxable` key at all
    )

    assert.equal(sent.length, 2, 'the one shape that most needed the retry used to be skipped by it')
    const first = (sent[0].product as { variants: Array<Record<string, unknown>> }).variants
    const second = (sent[1].product as { variants: Array<Record<string, unknown>> }).variants
    assert.ok(!('taxable' in first[0]), 'the proactive half had already omitted it')
    assert.equal(second[0].taxable, false, 'the retry clears the value the listing still stores')
    assert.equal(result.ok, true, 'and the corrected retry succeeds')
    assert.equal(result.retriedGiftCard, true)
  })

  test('a payload with no variant list to correct is never resent', async () => {
    let calls = 0
    const result = await shopify.sendProductPayloadWithTaxableFallback(
      async () => {
        calls++
        return new Response(GIFT_CARD_422, { status: 422 })
      },
      { product: { id: 1, title: 'Gift Card' } },
    )

    assert.equal(result.ok, false)
    assert.equal(result.retriedGiftCard, false)
    assert.equal(calls, 1, 'there is no variant to correct, so a resend could only repeat the failure')
  })

  test('a payload whose variants already sent taxable:false is never resent', async () => {
    // Attempt 1 already carried the only value Shopify accepts; if it was
    // still rejected, a byte-identical resend could not possibly help.
    let calls = 0
    const result = await shopify.sendProductPayloadWithTaxableFallback(
      async () => {
        calls++
        return new Response(GIFT_CARD_422, { status: 422 })
      },
      payload({ taxable: false }),
    )

    assert.equal(result.ok, false)
    assert.equal(result.retriedGiftCard, false)
    assert.equal(calls, 1, 'never resend a body that could not change anything')
  })

  test('a non-422 failure keeps its status and body with no retry', async () => {
    let calls = 0
    const result = await shopify.sendProductPayloadWithTaxableFallback(
      async () => {
        calls++
        return new Response('{"errors":"Forbidden"}', { status: 403 })
      },
      payload({ taxable: true }),
    )

    assert.equal(result.ok, false)
    assert.equal(result.status, 403)
    assert.equal(result.retriedGiftCard, false)
    assert.equal(calls, 1)
    assert.match(result.text, /Forbidden/)
  })

  test('a retry that also fails reports the second failure, not the first', async () => {
    let calls = 0
    const result = await shopify.sendProductPayloadWithTaxableFallback(
      async () => {
        calls++
        return calls === 1
          ? new Response(GIFT_CARD_422, { status: 422 })
          : new Response('{"errors":{"base":["product could not be saved"]}}', { status: 422 })
      },
      payload({ taxable: true, giftCard: true }),
    )

    assert.equal(result.ok, false)
    assert.equal(result.retriedGiftCard, true, 'the fallback was attempted')
    assert.equal(calls, 2, 'and only once')
    assert.match(result.text, /product could not be saved/, 'the surviving error is the real one')
  })
})

test('both outbound payload builders gate taxable on the gift-card check', () => {
  // The proactive layer lives inside two private builders, so pin it at the
  // source the way the queue-route test pins its routes: normalised to `\n`
  // so the assertion resolves identically on CRLF and LF.
  const source = readFileSync(join(__dirname, 'shopify.ts'), 'utf8').replace(/\r\n/g, '\n')

  const createStart = source.indexOf('async function createShopifyProduct(')
  assert.ok(createStart > 0, 'the create path exists')
  const create = source.slice(createStart, source.indexOf('\nasync function', createStart + 10))
  assert.ok(create.includes('isGiftCardProduct(local)'), 'the create path runs the proactive check')
  assert.ok(
    create.includes('const taxable = giftCard ? false : chargeOnTax'),
    'and resolves the value to an explicit false for a gift card, never an omitted key',
  )
  assert.ok(create.includes('variant.taxable = taxable'), 'the single-variant path sends it')
  assert.ok(create.includes('entry.taxable = taxable'), 'and so do the option variants')
  assert.ok(
    create.includes('sendProductPayloadWithTaxableFallback'),
    'and carries the resilient fallback for a listing we mis-read',
  )

  const updateStart = source.indexOf('async function updateShopifyProductContent(')
  assert.ok(updateStart > 0, 'the update path exists')
  const update = source.slice(updateStart, source.indexOf('\nasync function', updateStart + 10))
  assert.ok(
    update.includes('isGiftCardProduct(local, listingGiftCard)'),
    'the update path checks the live listing as well as the ERP row',
  )
  assert.ok(
    update.includes('const taxable = giftCard ? false : local.chargeOnTax !== false'),
    'and resolves the same explicit false for a gift card',
  )
  assert.ok(update.includes('entry.taxable = taxable'), 'which every option variant then sends')
  assert.ok(
    update.includes('sendProductPayloadWithTaxableFallback'),
    'the variant sync — where the 422 was reported — retries at taxable:false',
  )
})

describe('updateShopifyProductContent — end to end against a mocked Admin API', () => {
  /** The literal body the dashboard kept logging after PR #214 shipped. */
  const GIFT_CARD_422 = '{"errors":{"taxable":["cannot be applied to gift cards"]}}'
  const PRODUCT_ID = 8199240908893
  const SKU = `SHOPIFY-${PRODUCT_ID}`

  /** A neutral ERP row: nothing here says "gift card", so `taxable` is sent. */
  function localRow(): LocalProductForPush {
    return {
      id: 'PROD-1',
      name: 'Gift Card 500',
      sku: SKU,
      barcode: null,
      huid: null,
      category: 'Rings',
      collection: null,
      purity: null,
      supplier: null,
      vendor: 'Opal Line',
      productType: 'Rings',
      description: null,
      tags: null,
      image: null,
      images: [],
      sellingPrice: 500,
      compareAtPrice: null,
      stock: 1,
      trackInventory: true,
      chargeOnTax: true,
      shopifyId: String(PRODUCT_ID),
      shopifyStatus: 'synced',
      status: 'active',
      options: [{ name: 'Denomination', values: ['500'] }],
      variants: [
        {
          id: 'VAR-1',
          title: '500',
          optionValues: ['500'],
          sku: SKU,
          barcode: null,
          sellingPrice: 500,
          // Explicit zero: the legacy fallback would otherwise treat the stored
          // row price as an add-on and push 1015.00 instead of 500.00.
          priceAdjustment: 0,
          compareAtPrice: null,
          stock: 1,
        },
      ],
    }
  }

  /** Realistic REST `GET /products/{id}.json`: NO `gift_card`, blank `product_type`. */
  const listing = {
    id: PRODUCT_ID,
    title: 'Gift Card 500',
    handle: 'gift-card-500',
    body_html: '<p>Gift card</p>',
    vendor: 'Opal Line',
    product_type: '',
    tags: '',
    status: 'active',
    admin_graphql_api_id: `gid://shopify/Product/${PRODUCT_ID}`,
    images: [],
    variants: [
      {
        id: 6000001,
        product_id: PRODUCT_ID,
        title: '500',
        sku: SKU,
        requires_shipping: false,
        taxable: true,
        inventory_quantity: 1,
      },
    ],
  }

  test('the exact 422 is retried at taxable:false on the wire and the push succeeds', async () => {
    const originalFetch = globalThis.fetch
    const variantPushBodies: Array<string> = []
    let contentPushes = 0
    let listingGets = 0

    const json = (status: number, body: unknown) =>
      new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
      )
      const method = (init?.method ?? 'GET').toUpperCase()
      const sent = init?.body ? String(init.body) : ''

      if (/\/products\/\d+\.json$/.test(url.pathname)) {
        if (method === 'GET') {
          listingGets++
          return json(200, { product: listing })
        }
        if (method === 'PUT') {
          const parsed: Record<string, any> = sent ? JSON.parse(sent) : {}
          if (Array.isArray(parsed?.product?.variants)) {
            variantPushBodies.push(sent)
            // Shopify's real rule: a gift card rejects ANY variant that is not
            // explicitly taxable:false — a sent `true` or an omitted key (which
            // leaves the stored `true` in place) both fail.
            const violates = parsed.product.variants.some(
              (v: Record<string, unknown>) => Boolean(v) && typeof v === 'object' && v.taxable !== false,
            )
            if (violates) {
              return new Response(GIFT_CARD_422, {
                status: 422,
                headers: { 'content-type': 'application/json' },
              })
            }
            return json(200, { product: { id: PRODUCT_ID } })
          }
          contentPushes++
          return json(200, { product: { id: PRODUCT_ID } })
        }
      }
      // Collections, images, inventory: nothing this row asks for.
      return json(200, {})
    }) as typeof globalThis.fetch

    try {
      // The contract: a resolved promise is exactly what keeps the caller's
      // catch block — the only writer of the failed `Products · Update` sync
      // log row — from ever running.
      let thrown: unknown = null
      try {
        await shopify.updateShopifyProductContent(localRow())
      } catch (err) {
        thrown = err
      }

      assert.equal(thrown, null, `the push must not throw "while syncing variants": ${String(thrown)}`)
      assert.ok(listingGets >= 1, 'the listing was read first (no gift_card field to see there)')
      assert.equal(contentPushes, 1, 'the content PUT ran once')
      assert.equal(
        variantPushBodies.length,
        2,
        `expected 422 then one retry, saw ${variantPushBodies.length} variant PUT(s)`,
      )

      const first = JSON.parse(variantPushBodies[0]).product.variants[0]
      const second = JSON.parse(variantPushBodies[1]).product.variants[0]
      assert.equal(first.taxable, true, 'a normal-looking row still ships taxable:true')
      assert.equal(second.taxable, false, 'the retry states the only value Shopify accepts')
      assert.ok(
        !variantPushBodies[1].includes('"taxable":true'),
        `no taxable:true may survive onto the wire, got: ${variantPushBodies[1]}`,
      )
      assert.equal(second.sku, SKU, 'every other variant field survives the correction')
      assert.equal(second.price, '500.00', 'including the price')
      assert.equal(second.option1, '500', 'and the option value')
    } finally {
      globalThis.fetch = originalFetch
    }
  })
})

describe('updateShopifyProductContent — gift card detected BEFORE the send', () => {
  const GIFT_CARD_422 = '{"errors":{"taxable":["cannot be applied to gift cards"]}}'
  const PRODUCT_ID = 8199240908893
  const SKU = `SHOPIFY-${PRODUCT_ID}`

  /** The same listing, but the ERP row already says "Gift Cards". */
  function giftCardRow(): LocalProductForPush {
    return {
      id: 'PROD-1',
      name: 'Gift Card 500',
      sku: SKU,
      barcode: null,
      huid: null,
      category: 'Gift Cards',
      collection: null,
      purity: null,
      supplier: null,
      vendor: 'Opal Line',
      productType: 'Gift Cards',
      description: null,
      tags: null,
      image: null,
      images: [],
      sellingPrice: 500,
      compareAtPrice: null,
      stock: 1,
      trackInventory: true,
      chargeOnTax: true,
      shopifyId: String(PRODUCT_ID),
      shopifyStatus: 'synced',
      status: 'active',
      options: [{ name: 'Denomination', values: ['500'] }],
      variants: [
        {
          id: 'VAR-1',
          title: '500',
          optionValues: ['500'],
          sku: SKU,
          barcode: null,
          sellingPrice: 500,
          priceAdjustment: 0,
          compareAtPrice: null,
          stock: 1,
        },
      ],
    }
  }

  test('the proactive taxable:false is accepted on the first attempt — no 422 at all', async () => {
    const originalFetch = globalThis.fetch
    const variantPushBodies: Array<string> = []

    const json = (status: number, body: unknown) =>
      new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
      const method = (init?.method ?? 'GET').toUpperCase()
      const sent = init?.body ? String(init.body) : ''

      if (/\/products\/\d+\.json$/.test(url.pathname)) {
        if (method === 'GET') {
          return json(200, {
            product: {
              id: PRODUCT_ID,
              title: 'Gift Card 500',
              // No `gift_card` field on this REST object, and product_type was
              // customised away from "Gift Cards" — but the STORED variant is
              // still taxable: true from an earlier push. Only an explicit
              // taxable:false in the PUT clears it.
              product_type: 'Store Credit',
              tags: '',
              images: [],
              variants: [
                {
                  id: 6000001,
                  product_id: PRODUCT_ID,
                  title: '500',
                  sku: SKU,
                  taxable: true,
                },
              ],
            },
          })
        }
        if (method === 'PUT') {
          const parsed: Record<string, any> = sent ? JSON.parse(sent) : {}
          if (Array.isArray(parsed?.product?.variants)) {
            variantPushBodies.push(sent)
            const violates = parsed.product.variants.some(
              (v: Record<string, unknown>) => Boolean(v) && typeof v === 'object' && v.taxable !== false,
            )
            if (violates) {
              return new Response(GIFT_CARD_422, {
                status: 422,
                headers: { 'content-type': 'application/json' },
              })
            }
            return json(200, { product: { id: PRODUCT_ID } })
          }
          return json(200, { product: { id: PRODUCT_ID } })
        }
      }
      return json(200, {})
    }) as typeof globalThis.fetch

    try {
      let thrown: unknown = null
      try {
        await shopify.updateShopifyProductContent(giftCardRow())
      } catch (err) {
        thrown = err
      }

      assert.equal(
        thrown,
        null,
        `the proactive path must not escape as "while syncing variants": ${String(thrown)}`,
      )
      assert.equal(
        variantPushBodies.length,
        1,
        `the explicit false is accepted first time — no retry needed, saw ${variantPushBodies.length} PUT(s)`,
      )
      const sent = variantPushBodies[0]
      const variant = JSON.parse(sent).product.variants[0]
      assert.equal(variant.taxable, false, 'the proactive half states false rather than omitting the key')
      assert.ok(
        !sent.includes('"taxable":true'),
        `no attempt may leave taxable:true on the wire, got: ${sent}`,
      )
      assert.equal(variant.sku, SKU, 'the rest of the variant is untouched')
    } finally {
      globalThis.fetch = originalFetch
    }
  })
})
