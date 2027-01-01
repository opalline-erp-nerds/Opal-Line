import type { Customer, Invoice, SalesOrder } from '@/types'

export type DateRangeFilter = '' | 'month' | '30d'

const round2 = (value: number) => Math.round((value + Number.EPSILON) * 100) / 100

export function invoiceBalance(invoice: Pick<Invoice, 'grandTotal' | 'paidAmount' | 'paymentStatus'>): number {
  if (invoice.paymentStatus === 'paid' || invoice.paymentStatus === 'refunded') return 0
  const paid = Number(invoice.paidAmount ?? 0)
  return Math.max(0, round2(Number(invoice.grandTotal ?? 0) - (Number.isFinite(paid) ? paid : 0)))
}

export function invoiceItemCount(invoice: Pick<Invoice, 'items'>): number | null {
  if (!invoice.items || invoice.items.length === 0) return null
  return invoice.items.reduce((sum, item) => sum + (Number(item.qty) || 0), 0)
}

function isManualOrderMark(tags: string | null | undefined, internalId?: string | null, shopifyId?: string | null): boolean {
  const tagText = String(tags ?? '').toLowerCase()
  if (tagText.includes('manual-order') || tagText.split(/[,\s]+/).includes('manual')) return true
  if (String(internalId ?? '').startsWith('MO-')) return true
  return String(shopifyId ?? '').trim().startsWith('MO-')
}

export function invoiceSource(invoice: Pick<Invoice, 'shopifyOrder'> & { orderTags?: string | null; orderInternalId?: string | null }): 'Shopify' | 'Manual' {
  const order = String(invoice.shopifyOrder ?? '').trim()
  if (isManualOrderMark(invoice.orderTags, invoice.orderInternalId, order)) return 'Manual'
  return order.startsWith('#') ? 'Shopify' : 'Manual'
}

export function orderSource(order: Pick<SalesOrder, 'shopifyId' | 'internalId' | 'tags'>): 'Shopify' | 'Manual' {
  if (isManualOrderMark(order.tags, order.internalId, order.shopifyId)) return 'Manual'
  const shopifyId = String(order.shopifyId ?? '').trim()
  if (shopifyId.startsWith('#')) return 'Shopify'
  return shopifyId ? 'Shopify' : 'Manual'
}

export function orderNetWeight(order: Pick<SalesOrder, 'lineItems'>): number | null {
  const items = order.lineItems ?? []
  if (items.length === 0) return null
  const total = items.reduce((sum, item) => sum + (Number(item.weight) || 0), 0)
  return total > 0 ? Math.round(total * 1000) / 1000 : null
}

export function inDateRange(value: string | null | undefined, range: DateRangeFilter, now = new Date()): boolean {
  if (!range) return true
  if (!value) return false
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return false
  if (range === 'month') {
    return date.getFullYear() === now.getFullYear() && date.getMonth() === now.getMonth()
  }
  const from = new Date(now)
  from.setDate(from.getDate() - 30)
  return date >= from
}

export function customerMissingContact(customer: Pick<Customer, 'name' | 'phone' | 'email'>): boolean {
  return !String(customer.phone ?? '').trim() || !String(customer.email ?? '').trim() || !String(customer.name ?? '').trim()
}

export function customerKey(name: string | null | undefined): string {
  return String(name ?? '').trim().toLowerCase()
}

function phoneDigits(phone: string | null | undefined): string {
  return String(phone ?? '').replace(/\D/g, '').slice(-10)
}

/** Phone first, then email, then name. Blank Shopify names still match on phone. */
export function customerRecordKeys(input: {
  name?: string | null
  phone?: string | null
  email?: string | null
}): string[] {
  const keys: string[] = []
  const phone = phoneDigits(input.phone)
  if (phone.length >= 8) keys.push(`p:${phone}`)
  const email = String(input.email ?? '').trim().toLowerCase()
  if (email) keys.push(`e:${email}`)
  const name = customerKey(input.name)
  if (name) keys.push(`n:${name}`)
  return keys
}

export function lookupCustomerValue<T>(
  map: Map<string, T>,
  customer: { name?: string | null; phone?: string | null; email?: string | null },
): T | undefined {
  for (const key of customerRecordKeys(customer)) {
    if (map.has(key)) return map.get(key)
  }
  return undefined
}

export function customerRecordMatches(
  customer: { name?: string | null; phone?: string | null; email?: string | null },
  record: { name?: string | null; phone?: string | null; email?: string | null },
): boolean {
  const left = new Set(customerRecordKeys(customer))
  return customerRecordKeys(record).some((key) => left.has(key))
}
