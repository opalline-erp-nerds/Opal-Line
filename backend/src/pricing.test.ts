import 'dotenv/config'
import { before, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { CONSTANTS } from './constants'

// dotenv has already populated process.env — clear the database URL before the
// route modules load so db/client.ts never opens a real connection in tests.
delete process.env.DATABASE_URL

let dbRoutes: typeof import('./routes/db')
let quotations: typeof import('./routes/quotations')
let shopify: typeof import('./shopify')

before(async () => {
  dbRoutes = await import('./routes/db')
  quotations = await import('./routes/quotations')
  shopify = await import('./shopify')
})

describe('round2 / num helpers', () => {
  test('round2 rounds to two decimals', () => {
    assert.equal(dbRoutes.round2(1234.567), 1234.57)
    assert.equal(dbRoutes.round2(99.999), 100)
    assert.equal(dbRoutes.round2(10.1), 10.1)
    assert.equal(dbRoutes.round2(0), 0)
    assert.equal(dbRoutes.round2(-2.6749), -2.67)
  })

  test('num coerces numeric strings and falls back on garbage', () => {
    assert.equal(dbRoutes.num('42.5', 0), 42.5)
    assert.equal(dbRoutes.num('abc', 7), 7)
    assert.equal(dbRoutes.num(Number.POSITIVE_INFINITY, 3), 3)
    assert.equal(dbRoutes.num(undefined, 5), 5)
    assert.equal(dbRoutes.num(null, 5), 0) // Number(null) === 0
  })
})

describe('normalizeInvoiceItems (invoice line pricing)', () => {
  test('recomputes amount from weight x (rate + makingChargePerGram)', () => {
    // Correct formula: amount = weight × (silverRate + makingChargePerGram)
    // weight=10.5g, silverRate=92.5/g, makingCharge=150/g
    // amount = 10.5 × (92.5 + 150) = 10.5 × 242.5 = 2546.25
    const rows = dbRoutes.normalizeInvoiceItems([
      { product: ' Silver Chain ', sku: ' C1 ', qty: 1, weight: 10.5, silverRate: 92.5, makingCharge: 150 },
    ])
    assert.equal(rows.length, 1)
    assert.equal(rows[0].product, 'Silver Chain')
    assert.equal(rows[0].sku, 'C1')
    assert.equal(rows[0].amount, 2546.25)
    // Verify component values
    assert.equal(rows[0].silverRate, 92.5)
    assert.equal(rows[0].makingCharge, 150)
    assert.equal(rows[0].weight, 10.5)
  })

  test('keeps the provided amount when weight or rate is missing', () => {
    const rows = dbRoutes.normalizeInvoiceItems([
      { product: 'Setting', sku: 'S1', weight: 0, amount: 450 },
      { product: 'Polish', sku: 'P1', weight: 5, silverRate: 0, amount: 100 },
    ])
    assert.equal(rows[0].amount, 450)
    assert.equal(rows[1].amount, 100)
  })

  test('clamps qty to at least 1 and floors fractions', () => {
    const rows = dbRoutes.normalizeInvoiceItems([
      { product: 'A', sku: 'A1', qty: 0, amount: 10 },
      { product: 'B', sku: 'B1', qty: 2.7, amount: 10 },
      { product: 'C', sku: 'C1', amount: 10 },
    ])
    assert.equal(rows[0].qty, 1)
    assert.equal(rows[1].qty, 2)
    assert.equal(rows[2].qty, 1)
  })

  test('drops rows with no sku and no product; coerces numeric strings', () => {
    const rows = dbRoutes.normalizeInvoiceItems([
      { sku: '', product: '', amount: 99 },
      'not-an-object',
      null,
      { product: 'Ring', sku: 'R1', weight: '2.5', silverRate: '40', makingCharge: 0 },
    ])
    assert.equal(rows.length, 1)
    assert.equal(rows[0].amount, 100) // 2.5 x 40
  })

  test('the managed silver rate overrides any client-supplied rate', () => {
    // The whole point of Silver Rate Management: a stale/tampered payload
    // carrying rate=290 must be repriced at the managed rate (300).
    const rows = dbRoutes.normalizeInvoiceItems(
      [{ product: 'Chain', sku: 'C9', weight: 2, silverRate: 290, makingCharge: 0 }],
      300,
    )
    assert.equal(rows[0].silverRate, 300)
    assert.equal(rows[0].amount, 600) // 2g x (300 + 0)
  })

  test('falls back to the provided rate only when no managed rate exists', () => {
    const rows = dbRoutes.normalizeInvoiceItems([
      { product: 'Ring', sku: 'R2', weight: 1, silverRate: 92.5, makingCharge: 0 },
    ])
    assert.equal(rows[0].silverRate, 92.5)
    // A managed rate of 0 (unset) must not zero out pricing.
    const zeroManaged = dbRoutes.normalizeInvoiceItems(
      [{ product: 'Ring', sku: 'R3', weight: 1, silverRate: 92.5, makingCharge: 0 }],
      0,
    )
    assert.equal(zeroManaged[0].silverRate, 92.5)
  })

  test('the ex-GST variant add-on enters the taxable amount once', () => {
    const [row] = dbRoutes.normalizeInvoiceItems([
      { product: 'Ring', sku: 'R-ADD', qty: 2, weight: 10, silverRate: 100, makingCharge: 0, priceAdjustment: 200 },
    ])
    assert.equal(row.priceAdjustment, 200)
    // 10 g × ₹100 + (2 × ₹200) = 1000 + 400.
    assert.equal(row.amount, 1400)
    // 3% GST is charged on the whole taxable subtotal, add-on included.
    assert.equal(quotations.computeTotals([row], 3, 0).grandTotal, 1442)
  })

  test('the verification example: 5g × ₹306 + 5g × ₹20 + ₹200 add-on @ 3%', () => {
    const [row] = dbRoutes.normalizeInvoiceItems(
      [{ product: 'Verify Ring', sku: 'INV-VERIFY', qty: 1, weight: 5, silverRate: 306, makingCharge: 20, priceAdjustment: 200 }],
      306,
    )
    assert.equal(row.amount, 1830)
    assert.equal(row.tax, 54.9)
    const totals = quotations.computeTotals([row], 3, 0)
    assert.equal(totals.subtotal, 1830)
    assert.equal(totals.gstAmount, 54.9)
    assert.equal(totals.grandTotal, 1884.9)
  })

  test('line tax is recomputed server-side and a tampered client tax is ignored', () => {
    const rows = dbRoutes.normalizeInvoiceItems(
      [{ product: 'Chain', sku: 'TAX-1', weight: 2, silverRate: 300, makingCharge: 0, tax: 999999 }],
      300,
      3,
    )
    assert.equal(rows[0].amount, 600)
    assert.equal(rows[0].tax, 18, 'tax = round2(amount × header GST rate), never the client value')
  })

  test('a non-3% invoice adds the ex-GST add-on directly and taxes the line the same way', () => {
    const [row] = dbRoutes.normalizeInvoiceItems(
      [{ product: 'Ring', sku: 'R-ADD5', qty: 2, weight: 10, silverRate: 100, makingCharge: 0, priceAdjustment: 315, tax: 9999 }],
      100,
      5,
    )
    // ₹315 ex-GST per add-on unit; 2 units = ₹630, on top of the ₹1000 base.
    assert.equal(row.amount, 1630)
    assert.equal(row.tax, 81.5)
  })

  test('a piece-rate line backs out its fixed rate at 3% and adds the ex-GST add-on', () => {
    const rows = dbRoutes.applyPieceRateItems(
      [{ product: 'Bangle', sku: 'BLG-12', qty: 2, amount: 0, tax: 9999 }],
      new Map([['blg-12', { fixed: 450, addOn: 224 }]]),
      12,
    )
    // ₹450 × 2 ÷ 1.03 = ₹873.79 of catalogue value; ₹224 × 2 ex-GST = ₹448.
    // The client-supplied tax is always recomputed at the invoice rate.
    assert.equal(rows[0].amount, 1321.79)
    assert.equal(rows[0].tax, 158.61)
  })

  test('line discount and HUID are stored without changing the line amount or tax', () => {
    const [row] = dbRoutes.normalizeInvoiceItems([
      { product: 'Ring', sku: 'R1', qty: 1, weight: 10, silverRate: 100, makingCharge: 0, discount: 40, huid: ' abc123 ' },
    ])
    assert.equal(row.amount, 1000)
    assert.equal(row.tax, 30)
    assert.equal(row.discount, 40)
    assert.equal(row.huid, 'abc123')
    const [blank] = dbRoutes.normalizeInvoiceItems([
      { product: 'Ring', sku: 'R2', qty: 1, weight: 10, silverRate: 100, makingCharge: 0, discount: -5, huid: '   ' },
    ])
    assert.equal(blank.amount, 1000)
    assert.equal(blank.discount, null)
    assert.equal(blank.huid, null)
  })

  test('a non-3% quotation backs its add-on out at the quotation rate', () => {
  test('a non-3% quotation adds the ex-GST add-on directly to the taxable amount', () => {
    const [row] = quotations.normalizeQuotationItems([
      { product: 'Ring', sku: 'Q-ADD12', qty: 1, weight: 10, silverRate: 100, makingCharge: 0, priceAdjustment: 336 },
    ])
    // ₹336 ex-GST, so the ₹1000 base + ₹336 = ₹1336 taxable.
    assert.equal(row.amount, 1336)
    assert.equal(quotations.computeTotals([row], 12, 0).grandTotal, 1496.32)
  })
})

describe('applyPieceRateItems (piece-rate invoice lines)', () => {
  test('bills the fixed piece rate × qty backed out of GST, not weight x rate + making', () => {
    const rows = dbRoutes.applyPieceRateItems(
      [{ product: 'Bangle', sku: 'BLG-001', qty: 3, weight: 12, silverRate: 92.5, makingCharge: 200, amount: 1310 }],
      new Map([['blg-001', { fixed: 450, addOn: 0 }]]),
    )
    assert.equal(rows[0].amount, 1310.68) // (450 × 3) ÷ 1.03
    assert.equal(rows[0].silverRate, 0)
    assert.equal(rows[0].makingCharge, 0)
  })

  test('matches the SKU case-insensitively and backs GST out once', () => {
    const rows = dbRoutes.applyPieceRateItems(
      [{ product: 'Ring', sku: ' RNG-9 ', qty: 1, amount: 999 }],
      new Map([['rng-9', { fixed: 333.335, addOn: 0 }]]),
    )
    assert.equal(rows[0].amount, 323.63)
  })

  test('adds the ex-GST add-on on top of the backed-out fixed price', () => {
    const rows = dbRoutes.applyPieceRateItems(
      [{ product: 'Bangle', sku: 'BLG-002', qty: 3, weight: 12, silverRate: 92.5, makingCharge: 200, amount: 1310 }],
      new Map([['blg-002', { fixed: 450, addOn: 100 }]]),
    )
    assert.equal(rows[0].priceAdjustment, 100)
    assert.equal(rows[0].amount, 1610.68) // 450 × 3 ÷ 1.03 + 100 × 3
    assert.equal(quotations.computeTotals(rows, 3, 0).grandTotal, 1659)
  })

  test('leaves non piece-rate lines untouched', () => {
    const items = [{ product: 'Chain', sku: 'CHN-1', qty: 2, weight: 10, silverRate: 92.5, makingCharge: 100, amount: 1950 }]
    const rows = dbRoutes.applyPieceRateItems(items, new Map([['other-sku', { fixed: 500, addOn: 0 }]]))
    assert.deepEqual(rows, items)
    assert.equal(rows[0].amount, 1950)
  })

  test('is a no-op with an empty rate map (nothing looked up)', () => {
    const items = [{ product: 'Pin', sku: 'PIN-1', qty: 1, amount: 150 }]
    assert.equal(dbRoutes.applyPieceRateItems(items, new Map()), items)
  })

  test('a zero or invalid fixed rate falls back to the line as sent', () => {
    const rows = dbRoutes.applyPieceRateItems(
      [{ product: 'Pin', sku: 'PIN-2', qty: 2, amount: 300 }],
      new Map([['pin-2', { fixed: 0, addOn: 0 }]]),
    )
    assert.equal(rows[0].amount, 300)
  })
})

describe('pieceRateMapFor (variant SKU resolution)', () => {
  const products = [
    { id: 'p-toy', sku: 'OL-GIF-001', pieceRateProduct: true, fixedPieceRate: 2000, sellingPrice: 2000 },
    { id: 'p-chain', sku: 'OL-CHN-001', pieceRateProduct: false, fixedPieceRate: null, sellingPrice: 4999 },
    { id: 'p-legacy', sku: 'OL-OLD-001', pieceRateProduct: true, fixedPieceRate: null, sellingPrice: 1500 },
  ]
  const variants = [
    { sku: 'OL-GIF-001-RED', productId: 'p-toy', title: 'Red', optionValues: ['Red'], sellingPrice: 2200, priceAdjustment: 200 },
    { sku: 'OL-GIF-001-WHI', productId: 'p-toy', title: 'White', optionValues: ['White'], sellingPrice: 2200, priceAdjustment: null },
    { sku: 'OL-GIF-001-DEF', productId: 'p-toy', title: 'Default Title', optionValues: ['Default Title'], sellingPrice: 4800, priceAdjustment: null },
    { sku: 'OL-CHN-001-L', productId: 'p-chain', title: 'Large', optionValues: ['Large'], sellingPrice: 5000, priceAdjustment: null },
  ]

  test("a variant's SKU resolves to its PARENT's piece rate and own add-on", () => {
    const rates = dbRoutes.pieceRateMapFor(['OL-GIF-001-RED'], products, variants)
    assert.deepEqual(rates.get('ol-gif-001-red'), { fixed: 2000, addOn: 200 }, 'the variant bills the fixed ₹/pc plus its add-on')
  })

  test('legacy effective prices and Default-Title mirrors resolve safely', () => {
    const rates = dbRoutes.pieceRateMapFor(['OL-GIF-001-WHI', 'OL-GIF-001-DEF'], products, variants)
    assert.deepEqual(rates.get('ol-gif-001-whi'), { fixed: 2000, addOn: 200 }, '2200 effective − ₹2000 fixed')
    assert.deepEqual(rates.get('ol-gif-001-def'), { fixed: 2000, addOn: 0 }, 'absolute mirror rows add nothing')
  })

  test("the product's own SKU resolves too, and weight-based rows never enter the map", () => {
    const rates = dbRoutes.pieceRateMapFor(['OL-GIF-001', 'OL-CHN-001', 'OL-CHN-001-L'], products, variants)
    assert.deepEqual(rates.get('ol-gif-001'), { fixed: 2000, addOn: 0 })
    assert.equal(rates.has('ol-chn-001'), false, 'a non Piece Rate product is never rewritten')
    assert.equal(rates.has('ol-chn-001-l'), false, 'nor is its variant')
  })

  test('legacy rows fall back to sellingPrice; unknown codes stay absent', () => {
    const rates = dbRoutes.pieceRateMapFor(['OL-OLD-001', 'NOPE'], products, variants)
    assert.deepEqual(rates.get('ol-old-001'), { fixed: 1500, addOn: 0 }, 'fixed_piece_rate was null — sellingPrice carries the rate')
    assert.equal(rates.has('nope'), false, 'an unknown code resolves to nothing')
  })

  test('the resolved map rewrites a variant line exactly like a parent line', () => {
    const rates = dbRoutes.pieceRateMapFor(['OL-GIF-001-RED'], products, variants)
    const [row] = dbRoutes.applyPieceRateItems(
      [
        {
          product: 'silver toy - red',
          sku: 'OL-GIF-001-RED',
          qty: 2,
          weight: 400,
          silverRate: 105,
          makingCharge: 20,
          amount: 45000,
        },
      ],
      rates,
    )
    assert.equal(row.amount, 4283.5, '₹2,000 × 2 ÷ 1.03 + ₹200 × 2 — never 400 g × (105 + 20)')
    assert.equal(row.priceAdjustment, 200)
    assert.equal(row.silverRate, 0)
    assert.equal(row.makingCharge, 0)
  })
})

describe('quotation normalization and totals', () => {
  test('computes line amount as round2(weight x (rate + makingChargePerGram))', () => {
    // Correct formula: amount = weight × (silverRate + makingChargePerGram)
    // weight=10.5g, silverRate=92.5/g, makingCharge=150/g
    // amount = 10.5 × (92.5 + 150) = 10.5 × 242.5 = 2546.25
    const rows = quotations.normalizeQuotationItems([
      { product: 'Chain', sku: 'C1', qty: 1, weight: 10.5, silverRate: 92.5, makingCharge: 150 },
    ])
    assert.equal(rows[0].amount, 2546.25)
    assert.equal(rows[0].makingCharge, 150)
  })

  test('adds the ex-GST add-on on quotation weight lines', () => {
    const [row] = quotations.normalizeQuotationItems([
      { product: 'Ring', sku: 'R-ADD', qty: 1, weight: 10.5, silverRate: 92.5, makingCharge: 150, priceAdjustment: 200 },
    ])
    assert.equal(row.priceAdjustment, 200)
    assert.equal(row.amount, 2746.25, '2546.25 + 200')
    assert.equal(quotations.computeTotals([row], 3, 0).grandTotal, 2828.64)
  })

  test('the verification example: 5g × ₹306 + 5g × ₹20 + ₹200 add-on @ 3%', () => {
    const [row] = quotations.normalizeQuotationItems([
      { product: 'Verify Ring', sku: 'Q-VERIFY', qty: 1, weight: 5, silverRate: 306, makingCharge: 20, priceAdjustment: 200 },
    ])
    assert.equal(row.amount, 1830)
    const totals = quotations.computeTotals([row], 3, 0)
    assert.equal(totals.subtotal, 1830)
    assert.equal(totals.gstAmount, 54.9)
    assert.equal(totals.grandTotal, 1884.9)
  })

  test('rounds once at the end for both paths with the new formula', () => {
    // Both paths now use the same formula: weight × (silverRate + makingChargePerGram)
    // weight=1.005, silverRate=1, makingCharge=0.004
    // amount = 1.005 × (1 + 0.004) = 1.00902 -> rounded to 1.01
    const [quoteRow] = quotations.normalizeQuotationItems([
      { product: 'X', sku: 'X1', weight: 1.005, silverRate: 1, makingCharge: 0.004 },
    ])
    const [invoiceRow] = dbRoutes.normalizeInvoiceItems([
      { product: 'X', sku: 'X1', weight: 1.005, silverRate: 1, makingCharge: 0.004 },
    ])
    assert.equal(quoteRow.amount, 1.01)
    assert.equal(invoiceRow.amount, 1.01)
  })

  test('computeTotals applies GST then discount', () => {
    const items = [{ amount: 1000 }, { amount: 500 }]
    assert.deepEqual(quotations.computeTotals(items, 3, 50), {
      subtotal: 1500,
      gstAmount: 45,
      grandTotal: 1495,
    })
  })

  test('computeTotals rounds GST to two decimals', () => {
    const t = quotations.computeTotals([{ amount: 99.99 }], 3, 0)
    assert.equal(t.subtotal, 99.99)
    assert.equal(t.gstAmount, 3) // 2.9997 -> 3
    assert.equal(t.grandTotal, 102.99)
  })

  test('computeTotals does not clamp a discount above the total', () => {
    const t = quotations.computeTotals([{ amount: 100 }], 3, 500)
    assert.equal(t.grandTotal, -397)
  })

  test('computeTotals with no items and no discount is all zeroes', () => {
    assert.deepEqual(quotations.computeTotals([], 3, 0), { subtotal: 0, gstAmount: 0, grandTotal: 0 })
  })
})

describe('backComputePricing / computeSellingPrice', () => {
  test('rejects non-positive inputs', () => {
    assert.equal(shopify.backComputePricing(0, 92.5), null)
    assert.equal(shopify.backComputePricing(-5, 92.5), null)
    assert.equal(shopify.backComputePricing(100, 0), null)
    assert.equal(shopify.backComputePricing(100, -1), null)
  })

  test('back-computes net weight with the default making charge', () => {
    const r = shopify.backComputePricing(1150, 90)
    assert.ok(r)
    assert.equal(r.makingCharge, CONSTANTS.DEFAULT_MAKING_CHARGE)
    const expected = 1150 / ((90 + CONSTANTS.DEFAULT_MAKING_CHARGE) * 1.03)
    assert.ok(Math.abs(r.netWeight - expected) < 1e-9)
  })

  test('round-trips back to the original selling price', () => {
    for (const price of [500, 1150, 25000.5, 999999.99]) {
      const r = shopify.backComputePricing(price, 92.5)
      assert.ok(r, `price ${price} should back-compute`)
      const reprice = shopify.computeSellingPrice(92.5, r.netWeight, r.makingCharge)
      assert.ok(Math.abs(reprice - price) <= 0.01, `reprice ${reprice} vs original ${price}`)
    }
  })

  test('selling price formula: (rate + making) x netWeight + 3% GST', () => {
    assert.equal(shopify.computeSellingPrice(92.5, 10, 20), 1158.75)
    assert.equal(shopify.computeSellingPrice(0, 10, 0), 0)
  })
})
