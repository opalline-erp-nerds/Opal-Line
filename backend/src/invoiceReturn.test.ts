import test from 'node:test'
import assert from 'node:assert/strict'

// Returns must be quantity-aware per invoice line: a partial return of one
// product can never flip the whole invoice into a "fully refunded"-style
// state or restock more units than were actually returned, and duplicate
// submissions must be rejected by the remaining-quantity check. These pure
// rules used to live inline in the route where nothing could pin them down.
import {
  aggregateReturnedBySku,
  parseStoredReturnItems,
  summarizeReturnLines,
  nextInvoiceStatus,
  parseReturnRequest,
  creditAmountFor,
  addReturnedQty,
  lineKey,
  returnIdentityKey,
  planReturnRestock,
  returnJournalAmounts,
  returnTotals,
} from './invoiceReturn'

function linesFixture() {
  return [
    { sku: 'A', product: 'Product A', qty: 3, amount: 300 },
    { sku: 'B', product: 'Product B', qty: 2, amount: 200 },
  ]
}

const none = new Map<string, number>()

test('stored return_items rollup aggregates quantities and skips cancelled credits', () => {
  const rows = [
    { status: 'processed', returnItems: [{ sku: 'A', qty: 1 }, { sku: 'B', qty: 2 }] },
    { status: 'processed', returnItems: [{ sku: 'A', qty: 2 }] },
    // Cancelled returns never merged inventory in — they must not consume
    // returnable quantity either.
    { status: 'cancelled', returnItems: [{ sku: 'A', qty: 99 }] },
    { status: null, returnItems: null },
    { status: 'processed', returnItems: 'not-a-list' },
  ] as never as Parameters<typeof aggregateReturnedBySku>[0]
  const returned = aggregateReturnedBySku(rows)
  assert.equal(returned.get(lineKey('A')), 3)
  assert.equal(returned.get(lineKey('B')), 2)
})

test('line summaries show sold / returned / remaining and cap returned at sold', () => {
  const returned = new Map([['a', 5]]) // intends to over-return
  const [a, b] = summarizeReturnLines(linesFixture(), returned)
  assert.deepEqual({ sku: a.sku, sold: a.sold, returned: a.returned, remaining: a.remaining, unitAmount: a.unitAmount }, {
    sku: 'A', sold: 3, returned: 3, remaining: 0, unitAmount: 100,
  })
  // Product B untouched: sold 2, returned 0.
  assert.deepEqual({ sku: b.sku, sold: b.sold, returned: b.returned, remaining: b.remaining }, {
    sku: 'B', sold: 2, returned: 0, remaining: 2,
  })
})

test('status derivation: no returns keeps the normal status, one piece is partial, everything is fully returned', () => {
  assert.equal(nextInvoiceStatus(summarizeReturnLines(linesFixture(), none)), null)
  const oneA = new Map([['a', 1]])
  assert.equal(nextInvoiceStatus(summarizeReturnLines(linesFixture(), oneA)), 'partially_returned')
  const all = new Map([['a', 3]])
  assert.equal(nextInvoiceStatus(summarizeReturnLines(linesFixture(), all)), 'partially_returned')
  const allB = new Map([['a', 3], ['b', 2]])
  assert.equal(nextInvoiceStatus(summarizeReturnLines(linesFixture(), allB)), 'fully_returned')
})

test('parseReturnRequest accepts a single piece of one product and leaves the rest returnable', () => {
  const lines = summarizeReturnLines(linesFixture(), none)
  const parsed = parseReturnRequest([{ sku: 'A', qty: 1 }], lines)
  assert.equal(parsed.error, undefined)
  assert.deepEqual(parsed.items, [{ sku: 'A', product: 'Product A', qty: 1, amount: 100 }])
  // The credit-note amount for the partial return.
  assert.equal(creditAmountFor(new Map([['a', 1]]), lines), 100)
})

test('parseReturnRequest clamps a whole-invoice request to what is still returnable', () => {
  const before: Array<{ sku: string; qty: number }> = [{ sku: 'A', qty: 1 }]
  const existing = new Map(before.map((x) => [lineKey(x.sku), x.qty]))
  const lines = summarizeReturnLines(linesFixture(), existing)
  const parsed = parseReturnRequest(null, lines)
  assert.equal(parsed.error, undefined)
  // Remaining after the partial A×1: A×2 and B×2 — not the sold quantities.
  const qty = new Map<string, number>(parsed.qtyBySku)
  assert.equal(qty.get('a'), 2)
  assert.equal(qty.get('b'), 2)
  assert.equal(creditAmountFor(qty, lines), 400)
})

test('parseReturnRequest rejects returns beyond sold minus already returned', () => {
  const existing = new Map([[lineKey('A'), 1]])
  const lines = summarizeReturnLines(linesFixture(), existing)
  const parsed = parseReturnRequest([{ sku: 'A', qty: 3 }], lines)
  assert.match(parsed.error ?? '', /sold 3, 1 already returned, 2 remaining/)
})

test('parseReturnRequest rejects a SKU that is already fully returned', () => {
  const existing = new Map([[lineKey('A'), 3], [lineKey('B'), 2]])
  const lines = summarizeReturnLines(linesFixture(), existing)
  const parsed = parseReturnRequest([{ sku: 'A', qty: 1 }], lines)
  assert.match(parsed.error ?? '', /All 3 of A have already been returned/)
})

test('parseReturnRequest rejects unknown SKUs and perilous quantities', () => {
  const lines = summarizeReturnLines(linesFixture(), none)
  assert.match(parseReturnRequest([{ sku: 'NOPE', qty: 1 }], lines).error ?? '', /not a line on this invoice/)
  assert.match(parseReturnRequest([{ sku: 'A', qty: 0 }], lines).error ?? '', /positive whole number/)
  assert.match(parseReturnRequest([{ sku: 'A', qty: -1 }], lines).error ?? '', /positive whole number/)
  assert.match(parseReturnRequest([{ sku: 'A', qty: 1.5 }], lines).error ?? '', /positive whole number/)
  // Case-insensitive SKU matching, dup entries aggregate across rows.
  const dup = parseReturnRequest([{ sku: 'a', qty: 2 }, { sku: 'A', qty: 1 }], lines)
  assert.equal(dup.error, undefined)
  assert.equal(dup.qtyBySku?.get('a'), 3)
})

test('addReturnedQty merges a fresh return into the cumulative rollup', () => {
  const returned = new Map([[lineKey('A'), 1]])
  addReturnedQty(returned, 'B', 2)
  addReturnedQty(returned, 'A', 2)
  const lines = summarizeReturnLines(linesFixture(), returned)
  assert.deepEqual(lines.map((l) => [l.sku, l.returned, l.remaining]), [['A', 3, 0], ['B', 2, 0]])
  // Case-insensitive duplicate keys never split.
  addReturnedQty(returned, 'a', 1)
  assert.equal(returned.get('a'), 4)
})

test('stored return_items parsing tolerates legacy single-object payloads and junk', () => {
  assert.deepEqual(parseStoredReturnItems({ items: [{ sku: 'A', qty: 2 }] }), [{ sku: 'a', qty: 2 }])
  assert.deepEqual(parseStoredReturnItems([{ sku: 'B', qty: '2' }, { sku: 'C', qty: 0 }]), [{ sku: 'b', qty: 2 }])
  assert.deepEqual(parseStoredReturnItems(null), [])
  assert.deepEqual(parseStoredReturnItems([null, undefined, 'junk']), [])
})

test('variant identity survives a renamed or blank SKU; SKU remains the legacy fallback', () => {
  assert.equal(returnIdentityKey('RENAMED', 'red'), 'variant:red')
  assert.equal(returnIdentityKey('', 'red'), 'variant:red')
  assert.equal(returnIdentityKey('OLD-RED', null), 'old-red')
  assert.deepEqual(
    parseStoredReturnItems([{ sku: 'RENAMED', variantId: 'red', qty: 1 }]),
    [{ sku: 'renamed', qty: 1, variantId: 'red' }],
  )

  const invoice = [
    { sku: 'OLD-RED', variantId: 'red', qty: 2, locationId: 'LOC-DEFAULT' },
    { sku: 'OLD-WHITE', variantId: 'white', qty: 5, locationId: 'LOC-COUNTER' },
  ]
  assert.deepEqual(
    planReturnRestock(invoice, 'RENAMED', 2, { variantId: 'red' }),
    [{ qty: 2, locationId: 'LOC-DEFAULT' }],
    'the stored variant wins even when the SKU no longer matches',
  )
  assert.deepEqual(
    planReturnRestock(invoice, '', 2, { variantId: 'red' }),
    [{ qty: 2, locationId: 'LOC-DEFAULT' }],
    'a blank SKU is fine when the variant is authoritative',
  )
  assert.deepEqual(
    planReturnRestock([{ sku: 'OLD-RED', variantId: null, qty: 2 }], 'RENAMED', 1, { variantId: 'red' }),
    [{ qty: 1, locationId: null }],
    'a NULL-variant row is only a fallback when no exact variant row exists',
  )
})

test('variant lines with a blank SKU are still returnable and keyed by variant', () => {
  const lines = summarizeReturnLines([{ sku: '', variantId: 'red', qty: 2, amount: 200 }], none)
  assert.equal(lines.length, 1)
  assert.equal(lines[0]!.variantId, 'red')
  assert.equal(lines[0]!.remaining, 2)
  const parsed = parseReturnRequest([{ variantId: 'red', qty: 1 }], lines)
  assert.equal(parsed.error, undefined, 'an explicit variant request needs no SKU')
  assert.equal(parsed.items?.[0]?.variantId, 'red')
})

test('a SKU-only return resolves to its unique variant line, including legacy stored rows', () => {
  const invoiceLine = { sku: 'RED-1', variantId: 'red', qty: 4, amount: 400 }
  const lines = summarizeReturnLines([invoiceLine], none)
  const parsed = parseReturnRequest([{ sku: 'red-1', qty: 2 }], lines)
  assert.equal(parsed.error, undefined, 'clients that send only a SKU still work on variant lines')
  assert.equal(parsed.qtyBySku?.get('variant:red'), 2)
  assert.equal(parsed.items?.[0]?.variantId, 'red')

  const prior = aggregateReturnedBySku(
    [{ status: 'processed', returnItems: [{ sku: 'RED-1', qty: 1 }] }] as never,
    [invoiceLine],
  )
  assert.equal(prior.get('variant:red'), 1, 'an older credit note naming only the SKU counts against the variant')

  const sharedSku = summarizeReturnLines([
    { sku: 'SHARED', variantId: 'red', qty: 1, amount: 100 },
    { sku: 'SHARED', variantId: 'blue', qty: 1, amount: 100 },
  ], none)
  assert.match(
    parseReturnRequest([{ sku: 'SHARED', qty: 1 }], sharedSku).error ?? '',
    /more than one variant/,
    'a SKU reused by two variants must be disambiguated',
  )
})

// A credit note reverses the customer's RECEIVABLE, not just the ex-GST line
// value: `grandTotal + tdsAmount` is the figure postings.ts debits to Receivable
// for the sale and outstanding.ts counts as the invoice total. These pins keep
// the return, the journal and the dues in step.
const invoice = {
  subtotal: 1000, discount: 100, gst: 3, gstAmount: 30,
  grandTotal: 930, tdsAmount: 10,
}

test('a full return credits the whole receivable (grandTotal + TDS), never grandTotal − TDS', () => {
  const credit = returnTotals(1000, invoice)
  assert.deepEqual(credit, { taxable: 1000, gst: 30, discount: 100, tds: 10, amount: 940 })
  assert.equal(credit.amount, invoice.grandTotal + invoice.tdsAmount, 'the canonical receivable')
  assert.equal(credit.amount, 930 + 10)
})

test('a partial return reverses GST and discount/TDS on the same pro-rata basis', () => {
  const credit = returnTotals(250, invoice)
  assert.deepEqual(credit, { taxable: 250, gst: 7.5, discount: 25, tds: 2.5, amount: 235 })
  // amount/base equals taxable/subtotal (250/1000), so the journal's
  // GST/TDS/revenue portions land on exactly the same pro-rata split.
  const journal = returnJournalAmounts(credit.amount, invoice)
  assert.deepEqual(journal, { amount: 235, gst: 7.5, tds: 2.5, revenue: 225 })
  assert.equal(journal.revenue, 250 - 25, 'revenue reverses the ex-GST, post-discount slice')
})

test('a legacy invoice with no stored GST still reverses GST at its rate', () => {
  const legacy = { subtotal: 1000, gst: 5, grandTotal: 1050 }
  assert.deepEqual(returnTotals(1000, legacy), { taxable: 1000, gst: 50, discount: 0, tds: 0, amount: 1050 })
})

test('a full-return journal balances Dr Revenue + Dr GST + Dr TDS against Cr Receivable', () => {
  const j = returnJournalAmounts(940, invoice)
  assert.deepEqual(j, { amount: 940, gst: 30, tds: 10, revenue: 900 })
  assert.equal(j.revenue + j.gst + j.tds, j.amount, 'journal debits equal credits')
  // The invoice posted Cr Revenue 900 (1000 − 100), Cr GST 30, Cr TDS 10 and
  // Dr Receivable 940 — so every account returns to its pre-sale balance.
  assert.equal(j.revenue, 1000 - 100)
  assert.equal(j.amount, 930 + 10, 'mirrors the sale receivable exactly')
})
