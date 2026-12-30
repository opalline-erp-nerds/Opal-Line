import test from 'node:test'
import assert from 'node:assert/strict'
import type { Product } from '@/types'
import { flattenSellableItems, sellableItemPrice } from './sellableItems'
import { lineAmount, lineMakingValue } from './invoicePricing'
import {
  additiveVariantSalePrice,
  variantAddOnSellingPrice,
} from './variantSalePricing'

const RATE = 306

const ring = (): Product => ({
  id: 'p-ring',
  name: 'zxven',
  sku: 'OL-RNG-015',
  barcode: null,
  huid: null,
  category: 'Rings',
  collection: 'Silver Jewels',
  collectionId: null,
  categoryId: null,
  purity: 92.5,
  grossWeight: 5,
  stoneWeight: 0,
  netWeight: 5,
  makingCharge: 60,
  gst: 3,
  hsn: '71131130',
  supplier: '',
  silverRate: RATE,
  sellingPrice: 1884.9,
  pieceRateProduct: null,
  fixedPieceRate: null,
  stock: 4,
  reorderLevel: 0,
  shopifyStatus: 'not-listed',
  status: 'active',
  createdAt: '2026-01-01',
  variants: [{
    id: 'v-colour',
    productId: 'p-ring',
    name: 'colour',
    sku: 'OL-RNG-015-COLOUR',
    sellingPrice: 671.56,
    priceAdjustment: 0,
    makingCharge: 20,
    grossWeight: 2,
    stock: 4,
  }],
})

test('selecting OL-RNG-015-COLOUR prices parent + variant, not the variant alone', () => {
  const [item] = flattenSellableItems([ring()])
  assert.equal(item!.sku, 'OL-RNG-015-COLOUR')
  assert.equal(item!.netWeight, 7)
  assert.equal(item!.additiveVariant, true)
  assert.equal(sellableItemPrice(item!, { silverRate: RATE }), 2556.46)
})

test('invoice preview uses making 340, not 7 g times one rate', () => {
  const sale = additiveVariantSalePrice({
    silverRate: RATE,
    parentWeight: 5,
    parentMaking: 60,
    variantWeight: 2,
    variantMaking: 20,
  })
  const line = {
    weight: sale.weight,
    silverRatePerGram: RATE,
    makingChargePerGram: 0,
    makingValue: sale.making,
  }
  assert.equal(lineMakingValue(line), 340)
  assert.equal(lineAmount(line), 2482)
  assert.notEqual(lineAmount({ ...line, makingValue: undefined, makingChargePerGram: 20 }), 2482)
})

test('re-save of the add-on price stays 671.56', () => {
  assert.equal(variantAddOnSellingPrice(RATE, 2, 20), 671.56)
  assert.equal(variantAddOnSellingPrice(RATE, 2, 20), 671.56)
})

test('blank variant weight or making is 0 and does not change the parent', () => {
  const sale = additiveVariantSalePrice({
    silverRate: RATE,
    parentWeight: 5,
    parentMaking: 60,
    variantWeight: '',
    variantMaking: '',
  })
  assert.equal(sale.variant.weight, 0)
  assert.equal(sale.variant.making, 0)
  assert.equal(sale.unitTotal, 1884.9)
})

test('qty 2 scales weight and amount', () => {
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
