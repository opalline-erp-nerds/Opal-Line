import test from 'node:test'
import assert from 'node:assert/strict'
import type { SellableItem } from '@/lib/sellableItems'
import {
  buildPurchaseInvoicePayload,
  buildPurchaseReturnPayload,
  filterPurchaseReport,
  purchaseEntryLineCost,
  purchaseEntryTotals,
  purchaseQtyFeedback,
  parsePurchaseQty,
  purchaseIsIntraState,
  purchaseOpeningPayment,
  suggestDocumentNumber,
  suggestPurchaseBillNumber,
  financialYearLabel,
  type PurchaseEntryLine,
} from './purchaseEntry'

const weightItem: SellableItem = {
  productId: 'p-ring',
  variantId: null,
  sku: '100001',
  label: 'Silver Ring (100001)',
  productName: 'Silver Ring',
  variantName: null,
  basePrice: null,
  priceAdjustment: 0,
  price: null,
  netWeight: 25,
  makingCharge: 100,
  pricingType: 'weight_based',
  fixedPieceRate: null,
  stock: 4,
  stores: [],
}

const pieceItem: SellableItem = {
  productId: 'p-coin',
  variantId: 'v-coin',
  sku: 'COIN-1',
  label: 'Silver Coin - plain (COIN-1)',
  productName: 'Silver Coin',
  variantName: 'plain',
  basePrice: 500,
  priceAdjustment: 0,
  price: 500,
  netWeight: 10,
  makingCharge: 20,
  pricingType: 'piece_rate',
  fixedPieceRate: 500,
  stock: 2,
  stores: [],
}

function line(over: Partial<PurchaseEntryLine> = {}): PurchaseEntryLine {
  return {
    product: 'Silver Ring',
    sku: '100001',
    productId: 'p-ring',
    variantId: null,
    pricingType: 'weight_based',
    price: '',
    qty: '1',
    weight: '25',
    rate: '2000',
    cgstPercent: '1.5',
    sgstPercent: '1.5',
    ...over,
  }
}

const catalogue = [weightItem, pieceItem]

test('weight line totals are weight × rate plus GST, with the server split', () => {
  const totals = purchaseEntryTotals([line(), line({ product: '', sku: '', weight: '9', rate: '100' })], catalogue, true)
  // The blank line is ignored. 25 × 2000 = 50,000. GST 3% = 1,500.
  assert.equal(purchaseEntryLineCost(line(), catalogue), 50000)
  assert.equal(totals.items, 1)
  assert.equal(totals.weight, 25)
  assert.equal(totals.value, 50000)
  assert.equal(totals.discount, 0)
  assert.equal(totals.tax, 1500)
  assert.equal(totals.cgst, 750)
  assert.equal(totals.sgst, 750)
  assert.equal(totals.igst, 0)
  assert.equal(totals.grandTotal, 51500)
})

test('inter-state tax is stored as IGST and a piece-rate line ignores grams', () => {
  assert.equal(purchaseIsIntraState('29ABCDE1234F1Z5', '33AAAAA0000A1Z5'), false)
  assert.equal(purchaseIsIntraState('', '33AAAAA0000A1Z5'), true)
  const piece = line({
    product: 'Silver Coin - plain',
    sku: 'COIN-1',
    productId: 'p-coin',
    variantId: 'v-coin',
    pricingType: 'piece_rate',
    price: '500',
    qty: '2',
    weight: '40',
    rate: '2000',
    cgstPercent: '1.5',
    sgstPercent: '1.5',
  })
  const totals = purchaseEntryTotals([piece], catalogue, false)
  assert.equal(totals.value, 1000)
  assert.equal(totals.weight, 0)
  assert.equal(totals.tax, 30)
  assert.equal(totals.cgst, 0)
  assert.equal(totals.sgst, 0)
  assert.equal(totals.igst, 30)
  assert.equal(totals.grandTotal, 1030)
  assert.equal(totals.items, 2)
})

test('invoice payload matches the create endpoint and leaves unsaved fields out', () => {
  const built = buildPurchaseInvoicePayload({
    number: ' P-2026-001 ',
    supplier: ' Sri Lakshmi Silver Traders ',
    date: '2026-12-01',
    supplierGstin: ' 29abcde1234f1z5 ',
    status: 'pending',
    paidAmount: '',
    lines: [
      line(),
      line({
        product: 'Silver Coin - plain',
        sku: 'COIN-1',
        productId: 'p-coin',
        variantId: 'v-coin',
        pricingType: 'piece_rate',
        price: '500',
        qty: '2',
        weight: '40',
        rate: '2000',
        cgstPercent: '0',
        sgstPercent: '0',
      }),
    ],
    sellables: catalogue,
  })
  assert.equal(built.ok, true)
  if (!built.ok) return
  assert.deepEqual(built.payload, {
    number: 'P-2026-001',
    supplier: 'Sri Lakshmi Silver Traders',
    date: '2026-12-01',
    status: 'pending',
    paidAmount: 0,
    supplierGstin: '29abcde1234f1z5',
    paymentMethod: null,
    paymentDetail: null,
    paymentIfsc: null,
    invoiceNumber: null,
    items: [
      {
        product: 'Silver Ring',
        sku: '100001',
        productId: 'p-ring',
        variantId: null,
        qty: 1,
        weight: 25,
        rate: 2000,
        cost: 50000,
        tax: 1500,
      },
      {
        product: 'Silver Coin - plain',
        sku: 'COIN-1',
        productId: 'p-coin',
        variantId: 'v-coin',
        qty: 2,
        weight: 0,
        rate: 0,
        cost: 1000,
        tax: 0,
      },
    ],
  })
  const encoded = JSON.stringify(built.payload)
  assert.equal(encoded.includes('reference'), false)
  assert.equal(encoded.includes('discount'), false)
  assert.equal(encoded.includes('making'), false)
  assert.equal(encoded.includes('notes'), false)
})

test('invoice payload rejects a missing supplier or an empty line list', () => {
  const missingSupplier = buildPurchaseInvoicePayload({
    number: 'P-2026-001',
    supplier: '  ',
    date: '2026-12-01',
    supplierGstin: '',
    status: 'pending',
    paidAmount: '',
    lines: [line()],
    sellables: catalogue,
  })
  assert.deepEqual(missingSupplier, { ok: false, error: 'Select a supplier' })
  const empty = buildPurchaseInvoicePayload({
    number: 'P-2026-001',
    supplier: 'Sri Lakshmi',
    date: '2026-12-01',
    supplierGstin: '',
    status: 'pending',
    paidAmount: '',
    lines: [line({ product: '', sku: '' })],
    sellables: catalogue,
  })
  assert.equal(empty.ok, false)
})

test('return payload uses the existing route and status received', () => {
  const built = buildPurchaseReturnPayload({
    number: 'PR-2026-004',
    supplier: 'Sri Lakshmi Silver Traders',
    date: '2026-12-10',
    invoiceId: ' inv-1 ',
    lines: [line({ qty: '3', weight: '10', rate: '100', cgstPercent: '3', sgstPercent: '3' })],
    sellables: catalogue,
  })
  assert.equal(built.ok, true)
  if (!built.ok) return
  assert.equal(built.payload.status, 'received')
  assert.equal(built.payload.invoiceId, 'inv-1')
  assert.deepEqual(built.payload.items, [
    {
      product: 'Silver Ring',
      sku: '100001',
      productId: 'p-ring',
      variantId: null,
      qty: 3,
      weight: 10,
      rate: 100,
      amount: 1000,
    },
  ])
  assert.equal(JSON.stringify(built.payload).includes('reason'), false)
})

test('opening payment follows paid, partial and pending', () => {
  assert.deepEqual(purchaseOpeningPayment('pending', '500', 51500), { ok: true, status: 'pending', paidAmount: 0 })
  assert.deepEqual(purchaseOpeningPayment('paid', '', 51500), { ok: true, status: 'paid', paidAmount: 51500 })
  assert.deepEqual(purchaseOpeningPayment('partial', '1000', 51500), { ok: true, status: 'partial', paidAmount: 1000 })
  const tooMuch = purchaseOpeningPayment('partial', '51500', 51500)
  assert.equal(tooMuch.ok, false)
  const manual = buildPurchaseInvoicePayload({
    number: 'P-2026-009',
    supplier: 'Sri Lakshmi',
    date: '2026-12-10',
    supplierGstin: '',
    status: 'partial',
    paidAmount: '200',
    lines: [line({ product: 'Hand chain', sku: 'HAND-1', productId: null, variantId: null, pricingType: '', weight: '10', rate: '100', cgstPercent: '0', sgstPercent: '0' })],
    sellables: [],
  })
  assert.equal(manual.ok, true)
  if (!manual.ok) return
  assert.equal(manual.payload.status, 'partial')
  assert.equal(manual.payload.paidAmount, 200)
  assert.equal(manual.payload.items[0]?.productId, null)
  assert.equal(manual.payload.items[0]?.product, 'Hand chain')
})

test('report filter is inclusive on IST dates and supplier name', () => {
  const rows = [
    { id: '1', date: '2026-12-01', number: 'P-2026-001', supplier: 'Sri Lakshmi Silver Traders', total: 100, status: 'pending' },
    { id: '2', date: '2026-12-10', number: 'P-2026-002', supplier: 'Other Metals', total: 50, status: 'paid' },
    { id: '3', date: '2026-12-20', number: 'P-2026-003', supplier: 'Sri Lakshmi Silver Traders', total: 80, status: 'pending' },
  ]
  const filtered = filterPurchaseReport(rows, { from: '2026-12-01', to: '2026-12-10', supplier: 'sri lakshmi silver traders' })
  assert.deepEqual(filtered.map((row) => row.number), ['P-2026-001'])
  assert.deepEqual(
    filterPurchaseReport(rows, { from: '', to: '', supplier: '' }).map((row) => row.id),
    ['1', '2', '3'],
  )
  assert.deepEqual(
    filterPurchaseReport(rows, { from: '2026-12-20', to: '2026-12-20', supplier: 'Other Metals', bill: ' p-2026-001 ' }).map((row) => row.number),
    ['P-2026-001'],
  )
})

test('purchase bills start at PR-2026-2027-001 and continue inside that financial year', () => {
  assert.equal(financialYearLabel('2026-12-18'), '2026-2027')
  assert.equal(financialYearLabel('2027-03-31'), '2026-2027')
  assert.equal(financialYearLabel('2027-04-01'), '2027-2028')
  assert.equal(suggestPurchaseBillNumber([], '2026-12-18'), 'PR-2026-2027-001')
  assert.equal(
    suggestPurchaseBillNumber(['PR-2026-2027-001', 'PR-2026-001', 'P-2026-004'], '2026-12-18'),
    'PR-2026-2027-002',
  )
})

test('document numbers continue the highest suffix for the year', () => {
  assert.equal(suggestDocumentNumber('P', ['P-2026-001', 'P-2025-050', 'PI-2026-9'], 2026), 'P-2026-002')
  assert.equal(suggestDocumentNumber('PR', [], 2026), 'PR-2026-001')
})

test('purchase quantity is valid only as a whole number within available stock', () => {
  assert.equal(parsePurchaseQty('10'), 10)
  assert.equal(parsePurchaseQty('0'), null)
  assert.equal(parsePurchaseQty('10.5'), null)
  const ring = { ...weightItem, stock: 10 }
  const ok = purchaseQtyFeedback(
    [{ key: 'a', sku: ring.sku, product: 'Silver Ring', productId: ring.productId, variantId: null, qty: '10' }],
    [ring],
  )
  assert.deepEqual(ok.a, { tone: 'valid', message: '' })
  const over = purchaseQtyFeedback(
    [{ key: 'a', sku: ring.sku, product: 'Silver Ring', productId: ring.productId, variantId: null, qty: '11' }],
    [ring],
  )
  assert.deepEqual(over.a, { tone: 'invalid', message: 'Only 10 available.' })
  const split = purchaseQtyFeedback(
    [
      { key: 'a', sku: ring.sku, product: 'Silver Ring', productId: ring.productId, variantId: null, qty: '6' },
      { key: 'b', sku: ring.sku, product: 'Silver Ring', productId: ring.productId, variantId: null, qty: '5' },
    ],
    [ring],
  )
  assert.equal(split.a?.tone, 'valid')
  assert.deepEqual(split.b, { tone: 'invalid', message: 'Only 4 available.' })
})
