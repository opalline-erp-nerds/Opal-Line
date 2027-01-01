import type { SellableItem } from '@/lib/sellableItems'

/**
 * Scan and stock rules for the New Sales Invoice dialog.
 *
 * A label's QR is the SKU. Scanning a row that is already on the bill
 * increases its quantity; a new code adds a row with the same fields the
 * product picker writes. Stock is the catalogue count already on the
 * sellable row. The server still re-checks the whole basket inside the
 * invoice transaction — this only stops the counter sending a bill the
 * server would refuse.
 */

export interface InvoiceDraftLine {
  product: string
  sku: string
  productId: string
  variantId: string
  qty: string
  netWeight: string
  makingCharge: string
  /** Total making rupees for the line when parent and variant are priced separately. */
  makingValue?: string
  additiveVariant?: boolean
  parentNetWeight?: string
  parentMakingCharge?: string
  variantNetWeight?: string
  variantMakingCharge?: string
  pieceRate: string
  priceAdjustment: string
  /** Catalogue stock for this row. Null on a hand-typed line (not stock-checked). */
  stock: number | null
  /** Rupee discount for this line. Empty means none. Does not change the line price. */
  discount: string
  /** Hallmark HUID for this piece. Empty means none. */
  huid: string
}

export function emptyInvoiceLine(): InvoiceDraftLine {
  return {
    product: '',
    sku: '',
    productId: '',
    variantId: '',
    qty: '1',
    netWeight: '',
    makingCharge: '',
    makingValue: '',
    pieceRate: '',
    priceAdjustment: '',
    stock: null,
    discount: '',
    huid: '',
  }
}

export function isBlankInvoiceLine(line: InvoiceDraftLine): boolean {
  return line.sku.trim() === '' && line.product.trim() === ''
}

export function lineFromSellable(item: SellableItem): InvoiceDraftLine {
  const pieceRate = item.pricingType === 'piece_rate' && item.fixedPieceRate != null
  return {
    product: item.variantName ? `${item.productName} - ${item.variantName}` : item.productName,
    sku: item.sku,
    productId: item.productId,
    variantId: item.variantId ?? '',
    qty: '1',
    netWeight: pieceRate ? '' : item.netWeight != null ? String(item.netWeight) : '',
    makingCharge: pieceRate ? '' : item.makingCharge != null ? String(item.makingCharge) : '',
    makingValue: '',
    additiveVariant: Boolean(item.additiveVariant),
    parentNetWeight: item.parentNetWeight != null ? String(item.parentNetWeight) : '',
    parentMakingCharge: item.parentMakingCharge != null ? String(item.parentMakingCharge) : '',
    variantNetWeight: item.variantNetWeight != null ? String(item.variantNetWeight) : '',
    variantMakingCharge: item.variantMakingCharge != null ? String(item.variantMakingCharge) : '',
    pieceRate: pieceRate ? String(item.fixedPieceRate) : '',
    priceAdjustment: item.priceAdjustment ? String(item.priceAdjustment) : '',
    stock: item.stock,
    discount: '',
    huid: item.huid?.trim() ?? '',
  }
}

function sameItem(line: InvoiceDraftLine, item: SellableItem): boolean {
  return line.productId === item.productId && line.variantId === (item.variantId ?? '')
}

function lineQty(line: InvoiceDraftLine): number {
  return Math.max(0, Math.floor(Number(line.qty) || 0))
}

/** Why this bill cannot be saved, or null when every catalog line fits in stock. */
export function invoiceStockError(lines: InvoiceDraftLine[]): string | null {
  const groups = new Map<string, { name: string; qty: number; stock: number }>()
  for (const line of lines) {
    if (isBlankInvoiceLine(line) || line.stock == null) continue
    if (!line.productId && !line.sku.trim()) continue
    const key = `${line.productId}\n${line.variantId}`
    const current = groups.get(key) ?? { name: line.product || line.sku, qty: 0, stock: line.stock }
    current.qty += lineQty(line)
    current.stock = line.stock
    groups.set(key, current)
  }
  for (const group of groups.values()) {
    if (group.stock <= 0) return `${group.name} is out of stock`
    if (group.qty > group.stock) {
      return `${group.name}: only ${group.stock} in stock (${group.qty} on this bill)`
    }
  }
  return null
}

/**
 * Add the scanned item, or increase the quantity of the row already on the
 * bill. Returns the same lines when the scan would sell stock that is not there.
 */
export function applyInvoiceScan(
  lines: InvoiceDraftLine[],
  item: SellableItem,
): { lines: InvoiceDraftLine[]; error: string | null } {
  const name = item.variantName ? `${item.productName} - ${item.variantName}` : item.productName
  if (item.stock != null && item.stock <= 0) {
    return { lines, error: `${name} is out of stock` }
  }
  const filled = lines.filter((line) => !isBlankInvoiceLine(line))
  const existing = filled.find((line) => sameItem(line, item))
  if (existing) {
    const nextQty = lineQty(existing) + 1
    if (item.stock != null && nextQty > item.stock) {
      return { lines, error: `${name}: only ${item.stock} in stock` }
    }
    return {
      lines: lines.map((line) => (sameItem(line, item) && !isBlankInvoiceLine(line) ? { ...line, qty: String(nextQty), stock: item.stock } : line)),
      error: null,
    }
  }
  const added = [...filled, lineFromSellable(item)]
  const error = invoiceStockError(added)
  if (error) return { lines, error }
  return { lines: added, error: null }
}
