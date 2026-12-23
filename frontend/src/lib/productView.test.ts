import test from 'node:test'
import assert from 'node:assert/strict'
import { productPriceBreakdown, shopifyListingLabel, shopifyStatusLabel, stockStatus, variantReorderLevel } from './productView'

test('price breakdown matches the Size 12 jewellery example', () => {
  const breakdown = productPriceBreakdown({
    product: {
      netWeight: 4.2,
      makingCharge: 60,
      sellingPrice: 1557.36,
      gst: 3,
      costPrice: 1480,
      pieceRateProduct: false,
      fixedPieceRate: null,
      silverRate: 300,
    },
    silverRate: 300,
  })
  assert.equal(breakdown.silverValue, 1260)
  assert.equal(breakdown.makingValue, 252)
  assert.equal(breakdown.subtotal, 1512)
  assert.equal(breakdown.gst, 45.36)
  assert.equal(breakdown.computedPrice, 1557.36)
  assert.equal(breakdown.listedPrice, 1557.36)
  assert.equal(breakdown.difference, 0)
  assert.equal(breakdown.marginPct, 4.97)
})

test('price breakdown uses the selected variant weight and add-on', () => {
  const breakdown = productPriceBreakdown({
    product: {
      netWeight: 4.2,
      makingCharge: 60,
      sellingPrice: 1557.36,
      gst: 3,
      costPrice: 1480,
      pieceRateProduct: false,
      fixedPieceRate: null,
      silverRate: 300,
    },
    variant: {
      title: 'Size 14',
      grossWeight: 4.5,
      priceAdjustment: 0,
      sellingPrice: 0,
    },
    silverRate: 300,
  })
  assert.equal(breakdown.netWeight, 4.5)
  assert.equal(breakdown.silverValue, 1350)
  assert.equal(breakdown.makingValue, 270)
  assert.equal(breakdown.subtotal, 1620)
  assert.equal(breakdown.gst, 48.6)
  assert.equal(breakdown.computedPrice, 1668.6)
})

test('low stock shows only when reorder level is above 0', () => {
  assert.deepEqual(stockStatus(5, 2), { kind: 'in-stock', label: 'In stock' })
  assert.deepEqual(stockStatus(3, 3), { kind: 'low', label: 'Low stock' })
  assert.deepEqual(stockStatus(0, 2), { kind: 'out', label: 'Out of stock' })
  assert.deepEqual(stockStatus(3, 0), { kind: 'in-stock', label: 'In stock' })
  assert.deepEqual(stockStatus(1, null), { kind: 'in-stock', label: 'In stock' })
  assert.deepEqual(stockStatus(0, 0), { kind: 'out', label: 'Out of stock' })
  assert.deepEqual(stockStatus(-4, 5), { kind: 'out', label: 'Out of stock' })
})

test('variant reorder falls back to the product reorder when the variant has none', () => {
  assert.equal(variantReorderLevel({ reorderLevel: 5 }, { reorderLevel: null }), 5)
  assert.equal(variantReorderLevel({ reorderLevel: 5 }, { reorderLevel: 2 }), 2)
  assert.equal(stockStatus(4, variantReorderLevel({ reorderLevel: 5 }, { reorderLevel: null })).label, 'Low stock')
})

test('Shopify status labels stay the same for Overview and the Shopify tab', () => {
  assert.equal(shopifyStatusLabel('synced'), 'Synced')
  assert.equal(shopifyStatusLabel('deleted_on_shopify'), 'Deleted on Shopify')
  assert.equal(shopifyStatusLabel('not-listed'), 'Not listed')
  assert.equal(shopifyListingLabel('synced', 'active'), 'Listed · active')
  assert.equal(shopifyListingLabel('deleted_on_shopify', 'inactive'), 'Deleted on Shopify')
})
