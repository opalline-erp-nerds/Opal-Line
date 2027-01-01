import test from 'node:test'
import assert from 'node:assert/strict'
import {
  additiveVariantSalePrice,
  jewelleryPart,
  shopifyVariantPushWeight,
  variantAddOnSellingPrice,
} from './variantSalePricing'
import { buildPricedOrder } from './orderPricing'
import { variantPushPrice } from './shopify'

const RATE = 306

test('OL-RNG-015-COLOUR qty 1 is 7 g and 2556.46', () => {
  const parent = jewelleryPart(RATE, 5, 60)
  const variant = jewelleryPart(RATE, 2, 20)
  assert.equal(parent.total, 1884.9)
  assert.equal(variant.total, 671.56)
  const sale = additiveVariantSalePrice({
    silverRate: RATE,
    qty: 1,
    parentWeight: 5,
    parentMaking: 60,
    variantWeight: 2,
    variantMaking: 20,
  })
  assert.equal(sale.weight, 7)
  assert.equal(sale.silver, 2142)
  assert.equal(sale.making, 340)
  assert.equal(sale.taxable, 2482)
  assert.equal(sale.gst, 74.46)
  assert.equal(sale.total, 2556.46)
})

test('OL-RNG-015-COLOUR qty 2 is 14 g and 5112.92', () => {
  const sale = additiveVariantSalePrice({
    silverRate: RATE,
    qty: 2,
    parentWeight: 5,
    parentMaking: 60,
    variantWeight: 2,
    variantMaking: 20,
  })
  assert.equal(sale.weight, 14)
  assert.equal(sale.total, 5112.92)
})

test('blank variant weight or making charge is treated as 0', () => {
  const sale = additiveVariantSalePrice({
    silverRate: RATE,
    parentWeight: 5,
    parentMaking: 60,
    variantWeight: '',
    variantMaking: null,
  })
  assert.equal(sale.variant.weight, 0)
  assert.equal(sale.variant.making, 0)
  assert.equal(sale.total, 1884.9)
})

test('re-save keeps the stored variant add-on at 671.56, never 2556.46', () => {
  const first = variantAddOnSellingPrice(RATE, 2, 20)
  const second = variantAddOnSellingPrice(RATE, 2, 20)
  assert.equal(first, 671.56)
  assert.equal(second, 671.56)
  assert.notEqual(second, 2556.46)
})

test('reprice at the same rate keeps the add-on and the combined push price', () => {
  const addOn = variantAddOnSellingPrice(RATE, 2, 20)
  const push = variantPushPrice(1884.9, {
    title: 'colour',
    optionValues: ['colour'],
    sellingPrice: addOn,
    makingCharge: 20,
    grossWeight: 2,
  }, { netWeight: 5, makingCharge: 60, silverRate: RATE, gst: 3 })
  const pushAgain = variantPushPrice(1884.9, {
    title: 'colour',
    optionValues: ['colour'],
    sellingPrice: addOn,
    makingCharge: 20,
    grossWeight: 2,
  }, { netWeight: 5, makingCharge: 60, silverRate: RATE, gst: 3 })
  assert.equal(addOn, 671.56)
  assert.equal(push, 2556.46)
  assert.equal(pushAgain, 2556.46)
  assert.equal(shopifyVariantPushWeight(5, 2), 7)
})

test('buildPricedOrder bills the additive variant from catalogue add-on inputs', () => {
  const priced = buildPricedOrder(
    [{ title: 'zxven — colour', sku: 'OL-RNG-015-COLOUR', quantity: 1, price: 671.56 }],
    [{
      sku: 'OL-RNG-015-COLOUR',
      netWeight: 5,
      makingCharge: 60,
      parentNetWeight: 5,
      parentMakingCharge: 60,
      variantNetWeight: 2,
      variantMakingCharge: 20,
      additiveVariant: true,
    }],
    RATE,
  )
  assert.equal(priced.lines[0].weight, 7)
  assert.equal(priced.lines[0].silverValue, 2142)
  assert.equal(priced.lines[0].makingValue, 340)
  assert.equal(priced.lines[0].amount, 2482)
  assert.equal(priced.lines[0].price, 2556.46)
  assert.equal(priced.grandTotal, 2556.46)
})

test('a variant line still adds the parent when productSku names the parent', () => {
  const priced = buildPricedOrder(
    [{
      title: 'zxven — colour',
      sku: 'OL-RNG-015-COLOUR',
      productSku: 'OL-RNG-015',
      quantity: 1,
      price: 671.56,
    }],
    [
      { sku: 'OL-RNG-015', netWeight: 5, makingCharge: 60 },
      {
        sku: 'OL-RNG-015-COLOUR',
        netWeight: 5,
        makingCharge: 60,
        parentNetWeight: 5,
        parentMakingCharge: 60,
        variantNetWeight: 2,
        variantMakingCharge: 20,
        additiveVariant: true,
      },
    ],
    RATE,
  )
  assert.equal(priced.lines[0].price, 2556.46)
  assert.equal(priced.lines[0].weight, 7)
  assert.equal(priced.lines[0].makingValue, 340)
  assert.notEqual(priced.lines[0].price, 671.56)
  assert.notEqual(priced.lines[0].price, 1884.9)
})

test('re-save and reprice keep writing the add-on 671.56, never 2556.46', () => {
  const saved = variantAddOnSellingPrice(RATE, 2, 20)
  const resaved = variantAddOnSellingPrice(RATE, 2, 20)
  const repriced = variantAddOnSellingPrice(RATE, 2, 20)
  assert.equal(saved, 671.56)
  assert.equal(resaved, 671.56)
  assert.equal(repriced, 671.56)
})
