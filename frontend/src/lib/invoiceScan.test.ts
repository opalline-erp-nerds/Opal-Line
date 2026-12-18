import test from 'node:test'
import assert from 'node:assert/strict'
import type { SellableItem } from './sellableItems'
import { applyInvoiceScan, emptyInvoiceLine, invoiceStockError, lineFromSellable } from './invoiceScan'

function item(over: Partial<SellableItem> = {}): SellableItem {
  return {
    productId: 'p1',
    variantId: null,
    sku: 'OL-RNG-001',
    label: 'Ring (OL-RNG-001)',
    productName: 'Ring',
    variantName: null,
    basePrice: 100,
    priceAdjustment: 0,
    price: 100,
    netWeight: 5,
    makingCharge: 10,
    pricingType: 'weight_based',
    fixedPieceRate: null,
    stock: 2,
    stores: [],
    ...over,
  }
}

test('a scan adds a row and scanning it again increases quantity', () => {
  const first = applyInvoiceScan([emptyInvoiceLine()], item())
  assert.equal(first.error, null)
  assert.equal(first.lines.length, 1)
  assert.equal(first.lines[0]?.sku, 'OL-RNG-001')
  assert.equal(first.lines[0]?.qty, '1')
  const second = applyInvoiceScan(first.lines, item())
  assert.equal(second.error, null)
  assert.equal(second.lines.length, 1)
  assert.equal(second.lines[0]?.qty, '2')
})

test('a scan stops at the available stock, including a second row of the same item', () => {
  const full = applyInvoiceScan([emptyInvoiceLine()], item({ stock: 1 }))
  const again = applyInvoiceScan(full.lines, item({ stock: 1 }))
  assert.match(again.error ?? '', /only 1 in stock/)
  assert.equal(again.lines[0]?.qty, '1')

  const twoRows = [
    lineFromSellable(item({ stock: 2 })),
    { ...lineFromSellable(item({ stock: 2 })), qty: '2' },
  ]
  assert.match(invoiceStockError(twoRows) ?? '', /only 2 in stock \(3 on this bill\)/)
})

test('zero stock never adds a row', () => {
  const result = applyInvoiceScan([emptyInvoiceLine()], item({ stock: 0 }))
  assert.match(result.error ?? '', /out of stock/)
  assert.equal(result.lines[0]?.sku, '')
})

test('scanning the same item again keeps the HUID and the line discount', () => {
  const first = applyInvoiceScan([emptyInvoiceLine()], item({ huid: 'ABC123' }))
  const edited = first.lines.map((line) => ({ ...line, discount: '25', huid: 'TYPED1' }))
  const second = applyInvoiceScan(edited, item({ huid: 'ABC123' }))
  assert.equal(second.lines[0]?.qty, '2')
  assert.equal(second.lines[0]?.discount, '25')
  assert.equal(second.lines[0]?.huid, 'TYPED1')
  const fresh = lineFromSellable(item({ huid: 'ABC123' }))
  assert.equal(fresh.huid, 'ABC123')
  assert.equal(fresh.discount, '')
})

test('a hand-typed line with no catalogue stock is not blocked', () => {
  const line = { ...emptyInvoiceLine(), product: 'Custom chain', qty: '4' }
  assert.equal(invoiceStockError([line]), null)
})
