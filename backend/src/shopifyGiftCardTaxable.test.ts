/**
 * Gift cards must not carry `taxable`.
 *
 * Shopify rejects a gift-card variant that sends it with
 * `422 {"errors":{"taxable":["cannot be applied to gift cards"]}}`, which the
 * dashboard surfaced as a permanently red outbound job: the ERP row says
 * "Rings", the listing says gift card, and every push tripped over the same
 * field. Two defensible defences, both pinned here:
 *
 *   1. proactive — `isGiftCardProduct` decides before the send, from the ERP
 *      row (category / product type / collection) or from the listing we are
 *      about to update, so `taxable` never leaves the ERP;
 *   2. resilient — `sendProductPayloadWithTaxableFallback` answers the exact
 *      422 by dropping `taxable` and sending the payload once more, for the
 *      already-imported gift card whose ERP category was edited away.
 *
 * Neither half may cost a normal jewellery product its `taxable`, and neither
 * may turn an unrelated 422 into a blind resend that hides the real cause.
 *
 * No network and no database: DATABASE_URL is cleared before ./shopify loads.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { before, describe, test } from 'node:test'
import 'dotenv/config'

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

describe('stripTaxableFromPayload — what the retry removes', () => {
  test('drops taxable from every variant and leaves the rest byte-identical', () => {
    const before = payload({ taxable: true })
    const after = shopify.stripTaxableFromPayload(before)

    const variants = (after.product as { variants: Array<Record<string, unknown>> }).variants
    assert.equal(variants.length, 1)
    assert.ok(!('taxable' in variants[0]), 'taxable is gone')
    assert.deepEqual(
      { ...variants[0] },
      { option1: '925', sku: 'RING-925', price: '9250.00' },
      'nothing else about the variant changed',
    )
    const product = after.product as Record<string, unknown>
    assert.equal(product.title, 'Silver Ring')
    assert.equal(product.product_type, 'Rings')
    assert.ok('taxable' in (before.product as { variants: Array<Record<string, unknown>> }).variants[0], 'the original is untouched')
  })

  test('a payload with no variants is returned unchanged', () => {
    const body = { product: { title: 'Silver Ring' } }
    assert.equal(shopify.stripTaxableFromPayload(body), body)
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
    assert.equal(result.retriedWithoutTaxable, false)
    assert.equal(sent.length, 1, 'a healthy push is sent exactly once')
    const variants = (sent[0].product as { variants: Array<Record<string, unknown>> }).variants
    assert.equal(variants[0].taxable, true, 'the normal jewellery product keeps taxable')
    assert.deepEqual(await result.response.json(), { product: { id: 1 } }, 'the body is still readable on success')
  })

  test('the exact gift-card 422 is answered by one clean resend without taxable', async () => {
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
    assert.equal(result.retriedWithoutTaxable, true, 'the caller can see the fallback fired')
    assert.equal(sent.length, 2, 'exactly one retry — never a loop')

    const first = (sent[0].product as { variants: Array<Record<string, unknown>> }).variants
    const second = (sent[1].product as { variants: Array<Record<string, unknown>> }).variants
    assert.equal(first[0].taxable, true, 'the first attempt carried the offending field')
    assert.ok(!('taxable' in second[0]), 'the retry does not')
    assert.deepEqual(
      { ...second[0] },
      { option1: '925', sku: 'RING-925', price: '9250.00' },
      'only taxable was dropped — every other field survives',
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
    assert.equal(result.retriedWithoutTaxable, false)
    assert.equal(calls, 1, 'an unrelated 422 must not be retried away')
    assert.match(result.text, /price/, 'the real cause survives into the error message')
  })

  test('a payload that never carried taxable is not resent either', async () => {
    let calls = 0
    const result = await shopify.sendProductPayloadWithTaxableFallback(
      async () => {
        calls++
        return new Response(GIFT_CARD_422, { status: 422 })
      },
      payload({ giftCard: true }),
    )

    assert.equal(result.ok, false)
    assert.equal(result.retriedWithoutTaxable, false)
    assert.equal(calls, 1, 'there is nothing left to strip, so resending would only duplicate the call')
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
    assert.equal(result.retriedWithoutTaxable, false)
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
    assert.equal(result.retriedWithoutTaxable, true, 'the fallback was attempted')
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
  assert.ok(create.includes('if (!giftCard) variant.taxable'), 'and only sends taxable to a non-gift-card')
  assert.ok(create.includes('if (!giftCard) entry.taxable'), 'for its option variants too')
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
  assert.ok(update.includes('if (!giftCard) entry.taxable'), 'and gates taxable on it')
  assert.ok(
    update.includes('sendProductPayloadWithTaxableFallback'),
    'the variant sync — where the 422 was reported — retries without taxable',
  )
})
