import test from 'node:test'
import assert from 'node:assert/strict'
import { computeProductFormPricing } from './productFormPricing'

test('average purchase cost adds GST only when tax is charged', () => {
  const taxed = computeProductFormPricing({
    purBaseCost: '100',
    gst: '3',
    sellingPrice: '154.50',
    mrp: '206',
    chargeOnTax: true,
  })
  assert.equal(taxed.taxRate, 3)
  assert.equal(taxed.avgPurchaseCost, 103)

  const untaxed = computeProductFormPricing({
    purBaseCost: '100',
    gst: '3',
    sellingPrice: '150',
    mrp: '200',
    chargeOnTax: false,
  })
  assert.equal(untaxed.taxRate, 0)
  assert.equal(untaxed.avgPurchaseCost, 100, 'no GST is added when charge on tax is off')
})

test('sales margin uses average purchase cost as the denominator', () => {
  const pricing = computeProductFormPricing({
    purBaseCost: '100',
    gst: '3',
    sellingPrice: '150',
    mrp: '180',
    chargeOnTax: true,
  })
  // Avg pur cost = 103; (150 − 103) ÷ 103 × 100 = 45.63
  assert.equal(pricing.avgPurchaseCost, 103)
  assert.equal(pricing.grossProfitMargin, 45.63)
  assert.equal(pricing.markup, 45.63)
})

test('MRP margin compares MRP with selling price', () => {
  const pricing = computeProductFormPricing({
    purBaseCost: '100',
    gst: '3',
    sellingPrice: '150',
    mrp: '180',
    chargeOnTax: true,
  })
  // (180 − 150) ÷ 180 × 100 = 16.67
  assert.equal(pricing.mrpMargin, 16.67)
  assert.deepEqual(pricing.warnings, [])
})

test('selling below average cost and MRP below selling price warn without blocking', () => {
  const pricing = computeProductFormPricing({
    purBaseCost: '100',
    gst: '3',
    sellingPrice: '90',
    mrp: '80',
    chargeOnTax: true,
  })
  assert.equal(pricing.avgPurchaseCost, 103)
  assert.equal(pricing.grossProfit, -13)
  assert.equal(pricing.grossProfitMargin, -12.62)
  assert.equal(pricing.mrpMargin, -12.5)
  assert.equal(pricing.warnings.length, 2)
  assert.match(pricing.warnings[0], /Selling price is below average purchase cost/)
  assert.match(pricing.warnings[0], /Saving is still allowed/)
  assert.match(pricing.warnings[1], /M\.R\.P is below selling price/)
})
