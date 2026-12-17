import { sql } from 'drizzle-orm'
import { db } from './db/client'
import * as schema from './db/schema'
export interface InvoiceLike {
  id?: string | null
  grandTotal?: unknown
  tdsAmount?: unknown
  paymentStatus?: string | null
  status?: string | null
  number?: string | null
  shopifyOrder?: string | null
}

const round2 = (value: number) => Math.round((value + Number.EPSILON) * 100) / 100

export const INVOICE_TOTAL_SQL = sql<number>`greatest(coalesce(${schema.salesInvoices.grandTotal}, 0) + coalesce(${schema.salesInvoices.tdsAmount}, 0), 0)`

export const invoiceTotal = (row: InvoiceLike) => round2(Math.max(0, Number(row.grandTotal ?? 0) + Number(row.tdsAmount ?? 0) || 0))

export const CANCELLED_ORDER_INVOICE = sql`not exists (
  select 1
    from ${schema.salesOrders} as cancelled_order_link
   where (
     cancelled_order_link.invoice = ${schema.salesInvoices.number}
     or (
       nullif(trim(${schema.salesInvoices.shopifyOrder}), '') is not null
       and (
         cancelled_order_link.shopify_id = ${schema.salesInvoices.shopifyOrder}
         or cancelled_order_link.internal_id = ${schema.salesInvoices.shopifyOrder}
       )
     )
   )
   and (
     lower(coalesce(cancelled_order_link.status, '')) = 'cancelled'
     or cancelled_order_link.cancelled_at is not null
   )
)`

export const NOT_VOIDED = sql`coalesce(${schema.salesInvoices.status}, '') not in ('cancelled', 'refunded') and coalesce(${schema.salesInvoices.paymentStatus}, '') <> 'refunded' and ${CANCELLED_ORDER_INVOICE}`

export const NOT_FOREIGN_SHOPIFY = sql`not exists (select 1 from ${schema.salesOrders} as foreign_order where foreign_order.shopify_id = ${schema.salesInvoices.shopifyOrder} and foreign_order.shopify_store = 'not-in-store')`

export const COLLECTED_ON_INVOICE = sql`case
  when lower(coalesce(${schema.salesInvoices.paymentStatus}, '')) = 'paid'
    or lower(coalesce(${schema.salesInvoices.status}, '')) = 'paid'
    then ${INVOICE_TOTAL_SQL}
  else least(
    ${INVOICE_TOTAL_SQL},
    coalesce((
      select sum(coalesce(p.amount, 0))
        from ${schema.payments} p
       where p.invoice = ${schema.salesInvoices.number}
         and coalesce(p.amount, 0) > 0
         and lower(coalesce(p.status, '')) in ('success', 'settled', 'paid')
     ), 0)
   )
end`

/** Return statuses whose goods/credit have actually come back. */
export const POSTED_RETURN_STATUSES = ['processed', 'received', 'completed', 'refunded'] as const

/**
 * Credit value accepted against an invoice, from sales returns/credit notes.
 * A credit note links by `invoice_id`; an RMA links by the Shopify order name
 * (or the invoice number). Returns still requested/approved/in transit have
 * not reduced anything yet, so they are excluded.
 */
export const RETURNED_ON_INVOICE_SQL = sql`coalesce((
  select sum(coalesce(return_row.amount, 0))
    from ${schema.salesReturns} as return_row
   where lower(coalesce(return_row.status, '')) in ('processed', 'received', 'completed', 'refunded')
     and (
       return_row.invoice_id = ${schema.salesInvoices.id}
       or (
         return_row.invoice_id is null
         and return_row."order" is not null
         and (
           return_row."order" = ${schema.salesInvoices.shopifyOrder}
           or return_row."order" = ${schema.salesInvoices.number}
         )
       )
     )
), 0)`

export const UNPAID_INVOICE = sql<number>`greatest(${INVOICE_TOTAL_SQL} - (${COLLECTED_ON_INVOICE}) - (${RETURNED_ON_INVOICE_SQL}), 0)`

export const OPEN_INVOICE_WHERE = sql`${NOT_VOIDED} and ${NOT_FOREIGN_SHOPIFY} and ${UNPAID_INVOICE} > 0.005`

export const INVOICE_OUTSTANDING_SQL = UNPAID_INVOICE

export function isPaidFlag(row: InvoiceLike): boolean {
  return String(row.paymentStatus ?? '').toLowerCase() === 'paid' || String(row.status ?? '').toLowerCase() === 'paid'
}

export function invoiceCollected(row: InvoiceLike, paidByInvoice: Map<string, number>): number {
  const gross = invoiceTotal(row)
  if (isPaidFlag(row)) return gross
  return round2(Math.min(gross, Math.max(0, paidByInvoice.get(String(row.number ?? '')) ?? 0)))
}

export function postedReturns(): string[] {
  return [...POSTED_RETURN_STATUSES]
}

/**
 */
export async function creditedByInvoice(tx: any = db): Promise<Map<string, number>> {
  const credits = new Map<string, number>()
  if (!tx) return credits
  const rows = await tx
    .select({
      invoiceId: schema.salesReturns.invoiceId,
      order: schema.salesReturns.order,
      amount: schema.salesReturns.amount,
    })
    .from(schema.salesReturns)
    .where(sql`lower(coalesce(${schema.salesReturns.status}, '')) in ('processed', 'received', 'completed', 'refunded')`)
  for (const row of rows) {
    const amount = round2(Number(row.amount ?? 0))
    if (amount <= 0) continue
    const key = row.invoiceId
      ? `inv:${String(row.invoiceId)}`
      : row.order ? `ord:${String(row.order).trim()}` : ''
    if (!key) continue
    credits.set(key, round2((credits.get(key) ?? 0) + amount))
  }
  return credits
}

export function invoiceCredit(row: InvoiceLike, creditsByInvoice?: Map<string, number>): number {
  if (!creditsByInvoice) return 0
  const byId = row.id ? creditsByInvoice.get(`inv:${row.id}`) ?? 0 : 0
  const order = String(row.shopifyOrder ?? '').trim()
  const byOrder = order ? creditsByInvoice.get(`ord:${order}`) ?? 0 : 0
  // A returned order-level RMA names no invoice id; an invoice-linked credit
  // note names no order. They cannot both describe the same return.
  return round2(byId + byOrder)
}

export function invoiceOutstanding(
  row: InvoiceLike,
  paidByInvoice: Map<string, number>,
  creditsByInvoice?: Map<string, number>,
): number {
  const gross = invoiceTotal(row)
  return round2(Math.max(0, gross - invoiceCollected(row, paidByInvoice) - invoiceCredit(row, creditsByInvoice)))
}

export async function collectedByInvoice(tx: any = db): Promise<Map<string, number>> {
  const map = new Map<string, number>()
  if (!tx) return map
  const rows = await tx
    .select({
      invoice: schema.payments.invoice,
      total: sql<number>`coalesce(sum(case
        when coalesce(${schema.payments.amount}, 0) > 0
          and lower(coalesce(${schema.payments.status}, '')) in ('success', 'settled', 'paid')
          then ${schema.payments.amount}
        when coalesce(${schema.payments.amount}, 0) < 0
          and lower(coalesce(${schema.payments.gateway}, '')) = 'return'
          then abs(${schema.payments.amount})
        else 0
      end), 0)`,
    })
    .from(schema.payments)
    .where(
      sql`${schema.payments.invoice} is not null and (
        (coalesce(${schema.payments.amount}, 0) > 0
          and lower(coalesce(${schema.payments.status}, '')) in ('success', 'settled', 'paid'))
        or (coalesce(${schema.payments.amount}, 0) < 0
          and lower(coalesce(${schema.payments.gateway}, '')) = 'return')
      )`,
    )
    .groupBy(schema.payments.invoice)
  for (const row of rows) map.set(String(row.invoice), round2(Number(row.total ?? 0)))
  return map
}


export interface CustomerOutstanding {
  customer: string
  invoiceCount: number
  outstanding: number
  oldestDate: string | null
}

export async function customerOutstandings(): Promise<CustomerOutstanding[]> {
  if (!db) return []

  const rows = await db
    .select({
      customer: sql<string>`coalesce(nullif(trim(${schema.salesInvoices.customer}), ''), 'Unknown')`,
      invoiceCount: sql<number>`count(*)::int`,
      outstanding: sql<number>`coalesce(sum(${UNPAID_INVOICE}), 0)::float`,
      oldestDate: sql<string | null>`min(${schema.salesInvoices.date})::text`,
    })
    .from(schema.salesInvoices)
    .where(sql`${OPEN_INVOICE_WHERE} and ${UNPAID_INVOICE} > 0.005`)
    .groupBy(sql`coalesce(nullif(trim(${schema.salesInvoices.customer}), ''), 'Unknown')`)
    .orderBy(sql`coalesce(sum(${UNPAID_INVOICE}), 0) desc`)

  return rows.map((row) => ({
    customer: row.customer,
    invoiceCount: Number(row.invoiceCount ?? 0),
    outstanding: round2(Number(row.outstanding ?? 0)),
    oldestDate: row.oldestDate ?? null,
  }))
}

export async function receivableSummary() {
  if (!db) {
    return {
      outstanding: 0,
      paid: 0,
      credited: 0,
      invoicedTotal: 0,
      invoiceCount: 0,
      customers: [] as CustomerOutstanding[],
    }
  }

  const [customers, totals] = await Promise.all([
    customerOutstandings(),
    db
      .select({
        invoicedTotal: sql<number>`coalesce(sum(${INVOICE_TOTAL_SQL}), 0)::float`,
        creditedTotal: sql<number>`coalesce(sum(${RETURNED_ON_INVOICE_SQL}), 0)::float`,
        invoiceCount: sql<number>`count(*)::int`,
      })
      .from(schema.salesInvoices)
      .where(sql`${NOT_VOIDED} and ${NOT_FOREIGN_SHOPIFY}`),
  ])

  const outstanding = round2(customers.reduce((sum, row) => sum + row.outstanding, 0))
  const invoicedTotal = round2(Number(totals[0]?.invoicedTotal ?? 0))
  const credited = round2(Number(totals[0]?.creditedTotal ?? 0))
  const invoiceCount = Number(totals[0]?.invoiceCount ?? 0)

  return {
    outstanding,
    paid: round2(Math.max(0, invoicedTotal - outstanding - credited)),
    credited,
    invoicedTotal,
    invoiceCount,
    customers,
  }
}
