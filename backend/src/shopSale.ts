import { randomBytes } from 'node:crypto'
import { eq, inArray } from 'drizzle-orm'
import { db, schema } from './db/client'
import { gstOn, roundMoney } from './invoiceTotals'

export interface ShopSaleTotalsInput {
  subtotal: number
  discount: number
  oldSilverValue: number
  gstRate: number
}

export interface ShopSaleTotals {
  subtotal: number
  discount: number
  oldSilverValue: number
  taxable: number
  gstRate: number
  gstAmount: number
  roundOff: number
  grandTotal: number
  /** Cash discount plus old silver, the figure stored on the invoice. */
  storedDiscount: number
}

/**
 * Shop-sale bill: discount and old silver come off before GST, then the
 * payable is rounded to the nearest rupee. The stored invoice discount is
 * the sum of both credits so Taxable + GST − discount still reaches the
 * unrounded payable.
 */
export function shopSaleTotals(input: ShopSaleTotalsInput): ShopSaleTotals {
  const subtotal = Math.max(0, roundMoney(input.subtotal))
  const discount = Math.max(0, roundMoney(input.discount))
  const oldSilverValue = Math.max(0, roundMoney(input.oldSilverValue))
  const gstRate = Math.max(0, Number(input.gstRate) || 0)
  const storedDiscount = roundMoney(discount + oldSilverValue)
  const taxable = Math.max(0, roundMoney(subtotal - storedDiscount))
  const gstAmount = gstOn(taxable, gstRate)
  const raw = roundMoney(taxable + gstAmount)
  const grandTotal = Math.round(raw)
  const roundOff = roundMoney(grandTotal - raw)
  return { subtotal, discount, oldSilverValue, taxable, gstRate, gstAmount, roundOff, grandTotal, storedDiscount }
}

export function paymentStatusFromPaid(paidAmount: number, grandTotal: number): 'paid' | 'partial' | 'pending' {
  const paid = Math.max(0, roundMoney(paidAmount))
  if (grandTotal > 0 && paid + 0.001 >= grandTotal) return 'paid'
  if (paid > 0) return 'partial'
  return 'pending'
}

export function newPublicInvoiceToken(): string {
  return randomBytes(18).toString('hex')
}

export interface ShopSaleSettlement {
  discount: number
  oldSilverValue: number
  paidAmount: number
  paymentMethod: string
  billType: string
  salesperson: string
  huidBySku: Record<string, string>
}

/** Rewrite the just-raised invoice so its stored money matches the shop-sale screen. */
export async function settleShopSaleInvoice(invoiceNumber: string, sale: ShopSaleSettlement): Promise<void> {
  if (!db) return
  const [invoice] = await db.select().from(schema.salesInvoices).where(eq(schema.salesInvoices.number, invoiceNumber)).limit(1)
  if (!invoice) return
  const gstRate = sale.billType === 'estimate' ? 0 : Number(invoice.gst ?? 3)
  const totals = shopSaleTotals({
    subtotal: Number(invoice.subtotal ?? 0),
    discount: sale.discount,
    oldSilverValue: sale.oldSilverValue,
    gstRate,
  })
  const paymentStatus = paymentStatusFromPaid(sale.paidAmount, totals.grandTotal)
  const token = invoice.publicToken || newPublicInvoiceToken()
  await db
    .update(schema.salesInvoices)
    .set({
      gst: gstRate,
      gstAmount: totals.gstAmount,
      discount: totals.storedDiscount,
      grandTotal: totals.grandTotal,
      paymentMethod: sale.paymentMethod || invoice.paymentMethod,
      paymentStatus,
      status: paymentStatus === 'paid' ? 'paid' : 'issued',
      publicToken: token,
      salesperson: sale.salesperson || null,
      billType: sale.billType === 'estimate' ? 'estimate' : 'tax',
      oldSilverValue: totals.oldSilverValue,
      paidAmount: Math.max(0, roundMoney(sale.paidAmount)),
    })
    .where(eq(schema.salesInvoices.id, invoice.id))

  const items = await db.select().from(schema.salesInvoiceItems).where(eq(schema.salesInvoiceItems.invoiceId, invoice.id))
  const missingSkus = [...new Set(items.map((item) => String(item.sku ?? '').trim()).filter((sku) => sku && !sale.huidBySku[sku]))]
  const productHuids = missingSkus.length > 0
    ? await db.select({ sku: schema.products.sku, huid: schema.products.huid }).from(schema.products).where(inArray(schema.products.sku, missingSkus))
    : []
  const huidByProduct = new Map(productHuids.map((row) => [String(row.sku ?? ''), String(row.huid ?? '').trim()]))
  for (const item of items) {
    const sku = String(item.sku ?? '')
    const huid = sale.huidBySku[sku] || huidByProduct.get(sku) || ''
    if (!huid) continue
    await db.update(schema.salesInvoiceItems).set({ huid }).where(eq(schema.salesInvoiceItems.id, item.id))
  }

  if (invoice.shopifyOrder) {
    await db
      .update(schema.salesOrders)
      .set({
        discount: totals.storedDiscount,
        value: totals.grandTotal,
        payment: paymentStatus,
        gst: gstRate,
      })
      .where(eq(schema.salesOrders.shopifyId, invoice.shopifyOrder))
  }
}
