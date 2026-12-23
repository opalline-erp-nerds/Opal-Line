import { calculateJewelleryPrice } from '@/lib/utils'
import { variantAddOn, variantEffectivePrice, type VariantPriceFields } from '@/lib/productVariants'
import type { Product, ProductVariant } from '@/types'

export type StockStatusKind = 'in-stock' | 'low' | 'out'

export interface StockStatus {
  kind: StockStatusKind
  label: string
}

export interface PriceBreakdown {
  netWeight: number
  silverRate: number
  makingCharge: number
  gstRate: number
  silverValue: number
  makingValue: number
  addOn: number
  subtotal: number
  gst: number
  computedPrice: number
  listedPrice: number
  difference: number
  costPrice: number | null
  marginPct: number | null
}

const round2 = (value: number) => Math.round((value + Number.EPSILON) * 100) / 100

/**
 * Stock label for the product view.
 * Out of stock when nothing is on hand. Low stock only when a reorder level
 * above 0 is set and available stock is at or below that level.
 */
export function stockStatus(stock: number | null | undefined, reorderLevel: number | null | undefined): StockStatus {
  const qty = Number(stock)
  const onHand = Number.isFinite(qty) ? qty : 0
  if (onHand <= 0) return { kind: 'out', label: 'Out of stock' }
  const reorder = Number(reorderLevel)
  if (Number.isFinite(reorder) && reorder > 0 && onHand <= reorder) {
    return { kind: 'low', label: 'Low stock' }
  }
  return { kind: 'in-stock', label: 'In stock' }
}

/** One Shopify status label used by Overview and the Shopify tab. */
export function shopifyStatusLabel(status: Product['shopifyStatus'] | string | null | undefined): string {
  switch (status) {
    case 'synced':
      return 'Synced'
    case 'pending':
      return 'Pending'
    case 'error':
      return 'Error'
    case 'deleted_on_shopify':
      return 'Deleted on Shopify'
    case 'not-listed':
    default:
      return 'Not listed'
  }
}

export function shopifyListingLabel(
  status: Product['shopifyStatus'] | string | null | undefined,
  productStatus: Product['status'] | string | null | undefined,
): string {
  if (status === 'synced') return productStatus === 'inactive' ? 'Listed · inactive' : 'Listed · active'
  return shopifyStatusLabel(status)
}

export function variantNetWeight(
  product: Pick<Product, 'netWeight'>,
  variant?: Pick<ProductVariant, 'grossWeight'> | null,
): number {
  const variantWeight = Number(variant?.grossWeight)
  if (Number.isFinite(variantWeight) && variantWeight > 0) return variantWeight
  const productWeight = Number(product.netWeight)
  return Number.isFinite(productWeight) ? productWeight : 0
}

export function variantReorderLevel(
  product: Pick<Product, 'reorderLevel'>,
  variant?: Pick<ProductVariant, 'reorderLevel'> | null,
): number {
  if (variant?.reorderLevel != null && Number.isFinite(Number(variant.reorderLevel))) {
    return Number(variant.reorderLevel)
  }
  if (product.reorderLevel != null && Number.isFinite(Number(product.reorderLevel))) {
    return Number(product.reorderLevel)
  }
  return 0
}

/**
 * Jewellery price breakdown for the product or one variant.
 * Uses the same silver × grams + making × grams + 3% GST rule as the rest of
 * the ERP, then adds the variant add-on with GST (`addOn × 1.03`).
 */
export function productPriceBreakdown(params: {
  product: Pick<Product, 'netWeight' | 'makingCharge' | 'sellingPrice' | 'gst' | 'costPrice' | 'pieceRateProduct' | 'fixedPieceRate' | 'silverRate'>
  variant?: (VariantPriceFields & Pick<ProductVariant, 'grossWeight' | 'costPrice' | 'sellingPrice'>) | null
  silverRate?: number | null
}): PriceBreakdown {
  const { product, variant } = params
  const silverRate = Number(params.silverRate ?? product.silverRate) || 0
  const makingCharge = Number(product.makingCharge) || 0
  const gstRate = Number(product.gst)
  const gstPct = Number.isFinite(gstRate) ? gstRate : 3
  const netWeight = variantNetWeight(product, variant)
  const addOn = variant ? variantAddOn(variant) : 0
  const listedPrice = variant
    ? variantEffectivePrice(product.sellingPrice, variant)
    : Number(product.sellingPrice) || 0
  const costRaw = variant?.costPrice ?? product.costPrice
  const costPrice = costRaw != null && Number.isFinite(Number(costRaw)) && Number(costRaw) > 0 ? Number(costRaw) : null

  if (product.pieceRateProduct) {
    const computedPrice = Number(product.fixedPieceRate) || listedPrice
    const difference = round2(computedPrice - listedPrice)
    const marginPct = costPrice != null && listedPrice > 0 ? round2(((listedPrice - costPrice) / listedPrice) * 100) : null
    return {
      netWeight,
      silverRate,
      makingCharge,
      gstRate: gstPct,
      silverValue: 0,
      makingValue: 0,
      addOn,
      subtotal: computedPrice,
      gst: 0,
      computedPrice,
      listedPrice,
      difference,
      costPrice,
      marginPct,
    }
  }

  const priced = calculateJewelleryPrice({
    silverRatePerGram: silverRate,
    netWeightPerUnit: netWeight,
    makingChargePerGram: makingCharge,
    quantity: 1,
  })
  const addOnWithGst = round2(addOn * (1 + gstPct / 100))
  const computedPrice = round2(priced.finalPrice + addOnWithGst)
  const subtotal = round2(priced.subtotal + addOn)
  const gst = round2(computedPrice - subtotal)
  const difference = round2(computedPrice - listedPrice)
  const marginPct = costPrice != null && listedPrice > 0 ? round2(((listedPrice - costPrice) / listedPrice) * 100) : null

  return {
    netWeight,
    silverRate,
    makingCharge,
    gstRate: gstPct,
    silverValue: priced.silverValue,
    makingValue: priced.makingValue,
    addOn,
    subtotal,
    gst,
    computedPrice,
    listedPrice,
    difference,
    costPrice,
    marginPct,
  }
}

export function priceRange(values: number[]): { min: number; max: number } | null {
  const nums = values.filter((n) => Number.isFinite(n))
  if (nums.length === 0) return null
  return { min: Math.min(...nums), max: Math.max(...nums) }
}
