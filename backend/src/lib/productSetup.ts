/**
 * Product Setup fields for the Add Product form (the Sree Kandhas-style
 * screen).
 *
 * These are display and pricing preferences read only by that form — local
 * language, short name, margins, unit conversions, store location hints — so
 * they live in one `products.setup` jsonb value instead of ~40 columns.
 *
 * This module is the single gate on what may be stored there. Every write
 * (POST and PATCH /db/products) runs the body through `normalizeProductSetup`,
 * which returns either a fully typed object or a message the user can act on;
 * unknown keys are dropped so an old client can never bloat the column.
 */

export interface ProductSetup {
  localLanguage: string
  shortName: string
  /** STANDARD by default; the form only ever sends what the user chose. */
  pDependType: string
  /** Free-text third level under Category (the catalogue has no sub-category rows). */
  subCategory: string
  brandName: string
  modelNo: string
  cess: number | null
  additionalCessAmount: number | null
  purchaseBy: 'mrp' | 'cost'
  mrpMargin: number | null
  mrp: number | null
  salesMargin: number | null
  wholesaleMargin: number | null
  wholesaleRate: number | null
  rateValidation: boolean
  multiPrice: boolean
  fixedMargin: boolean
  batchExpiry: boolean
  looseItem: boolean
  weighScaleIntegration: boolean
  unitType: 'small' | 'middle' | 'big'
  bigUnit: string
  middleUnit: string
  smallUnit: string
  conversionBig: number | null
  conversionMiddle: number | null
  floor: string
  bin: string
  /** The General tab's storage "Section" — distinct from the product's Section. */
  storageSection: string
  shelf: string
  height: number | null
  width: number | null
  length: number | null
  billType: string
  stockStatus: 'REGULAR' | 'INACTIVE'
  ecommEnabled: boolean
  decimalRequired: number
  tagNumber: boolean
  outOfStock: boolean
  topDeals: boolean
  agentCommission: number | null
  points: number | null
  pointsRequired: boolean
  /** Pre-tax purchase base cost. Purchases must not rewrite this. */
  purBaseCost: number | null
  /** Weighted-average purchase cost, updated when a purchase is saved. */
  avgPurCost: number | null
  /** Add Product form: Adjustable Size product type (hides Options & variants). */
  adjustableSize: boolean
  /** Product size; automatically "Free Size" when Adjustable Size is selected. */
  size: string
}

export const EMPTY_PRODUCT_SETUP: ProductSetup = {
  localLanguage: '',
  shortName: '',
  pDependType: 'STANDARD',
  subCategory: '',
  brandName: '',
  modelNo: '',
  cess: null,
  additionalCessAmount: null,
  purchaseBy: 'mrp',
  mrpMargin: null,
  mrp: null,
  salesMargin: null,
  wholesaleMargin: null,
  wholesaleRate: null,
  rateValidation: true,
  multiPrice: false,
  fixedMargin: false,
  batchExpiry: false,
  looseItem: false,
  weighScaleIntegration: false,
  unitType: 'small',
  bigUnit: '',
  middleUnit: '',
  smallUnit: 'PCS',
  conversionBig: null,
  conversionMiddle: null,
  floor: '',
  bin: '',
  storageSection: '',
  shelf: '',
  height: null,
  width: null,
  length: null,
  billType: 'P',
  stockStatus: 'REGULAR',
  ecommEnabled: false,
  decimalRequired: 3,
  tagNumber: false,
  outOfStock: false,
  topDeals: false,
  agentCommission: null,
  points: null,
  pointsRequired: false,
  purBaseCost: null,
  avgPurCost: null,
  adjustableSize: false,
  size: '',
}

export type ProductSetupResult =
  | { ok: true; setup: ProductSetup }
  | { ok: false; error: string }

const TEXT_FIELDS: Array<[keyof ProductSetup, string, number]> = [
  ['localLanguage', 'Local language', 120],
  ['shortName', 'Short name', 60],
  ['pDependType', 'P. Depend type', 40],
  ['subCategory', 'Sub category', 120],
  ['brandName', 'Brand name', 120],
  ['modelNo', 'Model no', 120],
  ['bigUnit', 'Big unit', 40],
  ['middleUnit', 'Middle unit', 40],
  ['smallUnit', 'Small unit', 40],
  ['floor', 'Floor', 60],
  ['bin', 'Bin', 60],
  ['storageSection', 'Section', 60],
  ['shelf', 'Shelf', 60],
  ['billType', 'Bill type', 20],
  ['size', 'Size', 60],
]

const NUMBER_FIELDS: Array<[keyof ProductSetup, string, number, number]> = [
  ['cess', 'Cess %', 0, 100],
  ['additionalCessAmount', 'Adl.Cs.Amt', 0, 1_000_000_000],
  // Margins may be negative when a product sells below cost — a valid business
  // price that the form warns about instead of refusing to save.
  ['mrpMargin', 'M.R.P margin %', -1_000_000, 1_000_000],
  ['mrp', 'M.R.P', 0, 1_000_000_000],
  ['salesMargin', 'Sales margin %', -1_000_000, 1_000_000],
  ['wholesaleMargin', 'Wh.Sale margin %', -1_000_000, 1_000_000],
  ['wholesaleRate', 'Wh sales rate', 0, 1_000_000_000],
  ['conversionBig', 'Conversion factor big', 0.0001, 1_000_000],
  ['conversionMiddle', 'Conversion factor mid', 0.0001, 1_000_000],
  ['height', 'Height', 0, 1_000_000],
  ['width', 'Width', 0, 1_000_000],
  ['length', 'Length', 0, 1_000_000],
  ['agentCommission', 'Agent com %', 0, 100],
  ['points', 'Points', 0, 100_000_000],
  ['purBaseCost', 'Pur base cost', 0, 1_000_000_000],
  ['avgPurCost', 'Avg pur cost', 0, 1_000_000_000],
]

const BOOLEAN_FIELDS: Array<[keyof ProductSetup, string]> = [
  ['rateValidation', 'Rate validation'],
  ['multiPrice', 'MultiPrice'],
  ['fixedMargin', 'Fixed margin'],
  ['batchExpiry', 'Batch/Expiry'],
  ['looseItem', 'Loose item'],
  ['weighScaleIntegration', 'Weigh.Scale integration'],
  ['ecommEnabled', 'E-Comm'],
  ['tagNumber', 'Tag number'],
  ['outOfStock', 'Out of stock'],
  ['topDeals', 'Top deals'],
  ['pointsRequired', 'Pts req'],
  ['adjustableSize', 'Adjustable size'],
]

/** Validate and normalise a stored/submitted setup value. */
export function normalizeProductSetup(value: unknown): ProductSetupResult {
  if (value === null || value === undefined) return { ok: true, setup: { ...EMPTY_PRODUCT_SETUP } }
  if (typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, error: 'Product setup must be an object' }
  }

  const raw = value as Record<string, unknown>
  const setup: ProductSetup = { ...EMPTY_PRODUCT_SETUP }

  for (const [key, label, max] of TEXT_FIELDS) {
    const field = raw[key as string]
    if (field === undefined || field === null) continue
    if (typeof field !== 'string') return { ok: false, error: `${label} must be text` }
    const trimmed = field.trim()
    if (trimmed.length > max) return { ok: false, error: `${label} must be ${max} characters or fewer` }
    ;(setup as unknown as Record<string, unknown>)[key] = trimmed
  }

  for (const [key, label, min, max] of NUMBER_FIELDS) {
    const field = raw[key as string]
    if (field === undefined || field === null) continue
    // An emptied input (including whitespace) means "not set": null, not zero.
    if (typeof field === 'string' && field.trim() === '') continue
    const n = typeof field === 'number' ? field : typeof field === 'string' ? Number(field.trim()) : Number.NaN
    if (!Number.isFinite(n)) return { ok: false, error: `${label} must be a number` }
    if (min === 0.0001) {
      if (n <= 0 || n > max) return { ok: false, error: `${label} must be greater than 0` }
    } else if (n < min || n > max) {
      return { ok: false, error: `${label} must be between ${min} and ${max}` }
    }
    ;(setup as unknown as Record<string, unknown>)[key] = n
  }

  for (const [key, label] of BOOLEAN_FIELDS) {
    const field = raw[key as string]
    if (field === undefined || field === null) continue
    if (typeof field !== 'boolean') return { ok: false, error: `${label} must be yes or no` }
    ;(setup as unknown as Record<string, unknown>)[key] = field
  }

  // Adjustable Size always carries the Free Size product size.
  if (setup.adjustableSize && !setup.size) setup.size = 'Free Size'

  const purchaseBy = raw.purchaseBy
  if (purchaseBy !== undefined && purchaseBy !== null) {
    if (purchaseBy !== 'mrp' && purchaseBy !== 'cost') {
      return { ok: false, error: 'Purchase by must be MRP or Cost' }
    }
    setup.purchaseBy = purchaseBy
  }

  const unitType = raw.unitType
  if (unitType !== undefined && unitType !== null) {
    if (unitType !== 'small' && unitType !== 'middle' && unitType !== 'big') {
      return { ok: false, error: 'Unit type must be Small, Middle or Big' }
    }
    setup.unitType = unitType
  }

  const stockStatus = raw.stockStatus
  if (stockStatus !== undefined && stockStatus !== null) {
    if (stockStatus !== 'REGULAR' && stockStatus !== 'INACTIVE') {
      return { ok: false, error: 'Status must be REGULAR or INACTIVE' }
    }
    setup.stockStatus = stockStatus
  }

  const decimalRaw = raw.decimalRequired
  if (
    decimalRaw !== undefined &&
    decimalRaw !== null &&
    !(typeof decimalRaw === 'string' && decimalRaw.trim() === '')
  ) {
    const n = Number(decimalRaw)
    if (!Number.isInteger(n) || n < 0 || n > 6) {
      return { ok: false, error: 'Decimal req must be a whole number between 0 and 6' }
    }
    setup.decimalRequired = n
  }

  return { ok: true, setup }
}
