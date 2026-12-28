/**
 * Average purchase cost kept apart from Pur base cost.
 *
 * Pur base cost lives on products.setup.purBaseCost. The running average lives
 * on products.setup.avgPurCost and products.costPrice. A purchase updates the
 * average only.
 */

const round2 = (n: number) => Math.round(n * 100) / 100

function finiteCost(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null
  const n = Number(value)
  return Number.isFinite(n) && n >= 0 ? n : null
}

function setupRecord(setup: unknown): Record<string, unknown> {
  if (setup && typeof setup === 'object' && !Array.isArray(setup)) return { ...(setup as Record<string, unknown>) }
  return {}
}

/** Pre-tax Pur base cost, falling back to costPrice on rows saved before setup stored it. */
export function purBaseCostOf(input: { setup?: unknown; costPrice?: unknown }): number | null {
  const setup = setupRecord(input.setup)
  const stored = finiteCost(setup.purBaseCost)
  if (stored != null) return stored
  return finiteCost(input.costPrice)
}

/** Average purchase cost already on file, or the opening average from Pur base cost. */
export function avgPurCostOf(input: {
  setup?: unknown
  costPrice?: unknown
  gst?: unknown
  chargeOnTax?: unknown
}): number | null {
  const setup = setupRecord(input.setup)
  const stored = finiteCost(setup.avgPurCost)
  if (stored != null && stored > 0) return stored
  const base = purBaseCostOf(input)
  if (base == null || base <= 0) return finiteCost(input.costPrice)
  return averagePurchaseUnitCost(base, Number(input.gst) || 0, input.chargeOnTax !== false)
}

/** Average unit value: bill cost plus GST when the product charges tax. */
export function averagePurchaseUnitCost(unitCost: number, gst: number, chargeOnTax: boolean): number {
  const cost = Number(unitCost)
  if (!Number.isFinite(cost) || cost <= 0) return 0
  const rate = chargeOnTax && Number(gst) > 0 ? Number(gst) : 0
  return round2(cost * (1 + rate / 100))
}

export function nextAveragePurchaseCost(input: {
  oldStock: number
  oldAvg: number
  addedQty: number
  unitCost: number
  gst: number
  chargeOnTax: boolean
}): number {
  const addedQty = Math.floor(Number(input.addedQty) || 0)
  const unitValue = averagePurchaseUnitCost(input.unitCost, input.gst, input.chargeOnTax)
  const oldStock = Math.max(0, Math.floor(Number(input.oldStock) || 0))
  const oldAvg = Number(input.oldAvg) || 0
  if (addedQty <= 0 || unitValue <= 0) return round2(oldAvg)
  const newStock = oldStock + addedQty
  if (newStock <= 0) return unitValue
  return round2(oldStock > 0 && oldAvg > 0 ? (oldStock * oldAvg + addedQty * unitValue) / newStock : unitValue)
}

/**
 * Setup patch for a purchase stock-in.
 *
 * Pur base cost is snapshotted if the product never stored it, then left
 * unchanged. The average is re-weighted from the bill's unit cost.
 */
export function purchaseAveragePatch(input: {
  setup?: unknown
  costPrice?: unknown
  gst?: unknown
  chargeOnTax?: unknown
  oldStock: number
  addedQty: number
  unitCost: number
}): { avgPurCost: number; purBaseCost: number | null; setup: Record<string, unknown> } {
  const setup = setupRecord(input.setup)
  const purBaseCost = purBaseCostOf(input)
  const oldAvg = avgPurCostOf(input) ?? 0
  const avgPurCost = nextAveragePurchaseCost({
    oldStock: input.oldStock,
    oldAvg,
    addedQty: input.addedQty,
    unitCost: input.unitCost,
    gst: Number(input.gst) || 0,
    chargeOnTax: input.chargeOnTax !== false,
  })
  if (purBaseCost != null) setup.purBaseCost = purBaseCost
  setup.avgPurCost = avgPurCost
  return { avgPurCost, purBaseCost, setup }
}
