import assert from 'node:assert/strict'
import test from 'node:test'
import {
  avgPurCostOf,
  nextAveragePurchaseCost,
  purchaseAveragePatch,
  purBaseCostOf,
} from './purchaseAverageCost'

test('purchase average uses the bill cost and keeps GST on the same basis as the product form', () => {
  assert.equal(
    nextAveragePurchaseCost({
      oldStock: 0,
      oldAvg: 0,
      addedQty: 2,
      unitCost: 100,
      gst: 3,
      chargeOnTax: true,
    }),
    103,
  )
  assert.equal(
    nextAveragePurchaseCost({
      oldStock: 10,
      oldAvg: 103,
      addedQty: 10,
      unitCost: 200,
      gst: 3,
      chargeOnTax: true,
    }),
    154.5,
  )
})

test('a purchase snapshots Pur base cost and writes only the new average', () => {
  const patch = purchaseAveragePatch({
    setup: { brandName: 'Opal' },
    costPrice: 100,
    gst: 3,
    chargeOnTax: true,
    oldStock: 4,
    addedQty: 4,
    unitCost: 150,
  })
  assert.equal(patch.purBaseCost, 100)
  assert.equal(patch.setup.purBaseCost, 100)
  // Opening average is 103. New unit average is 154.50. Equal quantities → 128.75.
  assert.equal(patch.avgPurCost, 128.75)
  assert.equal(patch.setup.avgPurCost, 128.75)
  assert.equal(patch.setup.brandName, 'Opal')
  assert.equal(purBaseCostOf({ setup: patch.setup, costPrice: patch.avgPurCost }), 100)
  assert.equal(avgPurCostOf({ setup: patch.setup, costPrice: patch.avgPurCost, gst: 3, chargeOnTax: true }), 128.75)
})
