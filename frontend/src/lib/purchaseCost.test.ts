import test from 'node:test'
import assert from 'node:assert/strict'
import {
  averagePurchaseUnitCost,
  nextAveragePurchaseCost,
  productPurBaseCost,
  purchaseCostAutofill,
  stockWeightOnHand,
} from './purchaseCost'

test('selecting a product fills Cost from Pur base cost', () => {
  assert.equal(purchaseCostAutofill({ costPrice: 1480, setup: null }), '1480')
  assert.equal(
    purchaseCostAutofill({
      costPrice: 1600,
      setup: { purBaseCost: 1480, avgPurCost: 1600 } as never,
    }),
    '1480',
  )
  assert.equal(productPurBaseCost({ costPrice: 900, setup: { purBaseCost: 850 } as never }), 850)
  assert.equal(purchaseCostAutofill({ costPrice: null, setup: null }), '')
})

test('average purchase cost is the weighted average of the bill costs', () => {
  assert.equal(averagePurchaseUnitCost(100, 3, true), 103)
  assert.equal(averagePurchaseUnitCost(100, 3, false), 100)
  assert.equal(
    nextAveragePurchaseCost({
      oldStock: 0,
      oldAvg: 0,
      addedQty: 5,
      unitCost: 100,
      gst: 3,
      chargeOnTax: true,
    }),
    103,
  )
  // 10 on hand at 103, buy 10 at 200 → unit average 206. Combined average 154.50.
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

test('stock weight on hand is quantity times net weight', () => {
  assert.equal(stockWeightOnHand(4, 5.5), 22)
  assert.equal(stockWeightOnHand(0, 5.5), 0)
})
