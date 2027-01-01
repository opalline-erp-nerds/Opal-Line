import { useEffect, useState } from 'react'
import { useParams } from 'react-router-dom'
import { API_BASE } from '@/lib/api'
import { formatCurrency } from '@/lib/format'

interface PublicInvoice {
  number: string
  date: string | null
  customer: string | null
  billType: string
  paymentStatus: string | null
  paymentMethod?: string | null
  shopifyOrder?: string | null
  subtotal: number | null
  gst: number | null
  gstAmount: number | null
  discount: number | null
  grandTotal: number | null
  purity?: number | null
  items: Array<{
    product: string | null
    sku?: string | null
    huid: string | null
    qty: number | null
    weight: number | null
    silverRate?: number | null
    makingCharge?: number | null
    amount: number | null
  }>
  businessName: string | null
  businessGstin: string | null
  businessAddress: string | null
}

export default function PublicInvoicePage() {
  const { token } = useParams()
  const [invoice, setInvoice] = useState<PublicInvoice | null>(null)
  const [error, setError] = useState('')

  useEffect(() => {
    if (!token) return
    let cancelled = false
    fetch(`${API_BASE}/public/invoices/${encodeURIComponent(token)}`)
      .then(async (res) => {
        if (!res.ok) throw new Error('Invoice not found')
        return res.json() as Promise<PublicInvoice>
      })
      .then((data) => { if (!cancelled) setInvoice(data) })
      .catch(() => { if (!cancelled) setError('This invoice link is not valid.') })
    return () => { cancelled = true }
  }, [token])

  if (error) return <div className="mx-auto max-w-xl px-5 py-16 text-center text-sm text-muted-foreground">{error}</div>
  if (!invoice) return <div className="mx-auto max-w-xl px-5 py-16 text-center text-sm text-muted-foreground">Loading invoice…</div>

  const gst = Number(invoice.gstAmount ?? 0)
  const half = Math.round((gst / 2) * 100) / 100
  const gstRate = Number(invoice.gst ?? 3)
  const purity = Number(invoice.purity) > 0 ? Number(invoice.purity) : 92.5
  const purityText = String(purity <= 100 ? Math.round(purity * 10) : Math.round(purity))
  return (
    <div className="mx-auto max-w-4xl px-4 py-8">
      <div className="overflow-hidden rounded-lg border bg-white text-slate-900 shadow-sm">
        <div className="flex items-start justify-between bg-[#0e4f4a] px-5 py-4 text-white">
          <div>
            <div className="text-lg font-semibold tracking-wide">{invoice.businessName || 'OPAL LINE JEWELS'}</div>
            <div className="text-xs opacity-90">FINE SILVER · EST. LLP</div>
          </div>
          <div className="text-right text-xs">
            {invoice.businessAddress ? <div>{invoice.businessAddress}</div> : null}
            {invoice.businessGstin ? <div>GSTIN {invoice.businessGstin}</div> : null}
          </div>
        </div>
        <div className="px-5 py-4">
          <div className="mb-3 flex items-center justify-between text-sm">
            <div className="font-semibold tracking-widest">{invoice.billType === 'estimate' ? 'ESTIMATE' : 'TAX INVOICE'}</div>
            <div className="text-muted-foreground">Original for recipient</div>
          </div>
          <div className="mb-4 grid gap-3 sm:grid-cols-2">
            <div className="rounded-md border p-3 text-sm">
              <div className="mb-1 text-[11px] font-semibold tracking-wide text-[#b08948]">BILLED TO</div>
              <div className="font-semibold">{invoice.customer || 'Walk-in customer'}</div>
            </div>
            <div className="rounded-md border p-3 text-sm">
              <div className="mb-1 text-[11px] font-semibold tracking-wide text-[#b08948]">INVOICE DETAILS</div>
              <div className="flex justify-between"><span>Invoice no</span><b>{invoice.number}</b></div>
              <div className="flex justify-between"><span>Date</span><b>{invoice.date ? new Date(invoice.date).toLocaleString('en-IN') : '—'}</b></div>
              <div className="flex justify-between"><span>Payment</span><b>{[invoice.paymentStatus, invoice.paymentMethod].filter(Boolean).join(' · ') || '—'}</b></div>
              {invoice.shopifyOrder ? <div className="flex justify-between"><span>Order</span><b>{invoice.shopifyOrder}</b></div> : null}
            </div>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="bg-[#0e4f4a] text-left text-white">
                  <th className="px-2 py-1.5">#</th>
                  <th className="px-2 py-1.5">Product</th>
                  <th className="px-2 py-1.5">Purity / HUID</th>
                  <th className="px-2 py-1.5 text-right">Qty</th>
                  <th className="px-2 py-1.5 text-right">Net wt (g)</th>
                  <th className="px-2 py-1.5 text-right">Rate/g</th>
                  <th className="px-2 py-1.5 text-right">Making</th>
                  <th className="px-2 py-1.5 text-right">Taxable value</th>
                </tr>
              </thead>
              <tbody>
                {invoice.items.map((item, i) => (
                  <tr key={`${item.product}-${i}`} className="border-b">
                    <td className="px-2 py-1.5">{i + 1}</td>
                    <td className="px-2 py-1.5">
                      <div className="font-medium">{item.product}</div>
                      {item.sku ? <div className="text-xs text-muted-foreground">{item.sku}</div> : null}
                    </td>
                    <td className="px-2 py-1.5">
                      <div>{purityText}</div>
                      {item.huid ? <div className="text-xs text-muted-foreground">HUID {item.huid}</div> : null}
                    </td>
                    <td className="px-2 py-1.5 text-right">{Number(item.qty) || 0}</td>
                    <td className="px-2 py-1.5 text-right">{Number(item.weight ?? 0).toFixed(2)}</td>
                    <td className="px-2 py-1.5 text-right">{Number(item.silverRate) > 0 ? formatCurrency(item.silverRate, { decimals: true }) : '—'}</td>
                    <td className="px-2 py-1.5 text-right">{Number(item.makingCharge) > 0 ? formatCurrency(Number(item.weight ?? 0) * Number(item.makingCharge), { decimals: true }) : '—'}</td>
                    <td className="px-2 py-1.5 text-right">{formatCurrency(item.amount, { decimals: true })}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="mt-3 ml-auto w-full max-w-xs text-sm">
            <div className="flex justify-between"><span>Taxable Value</span><span>{formatCurrency(invoice.subtotal, { decimals: true })}</span></div>
            <div className="flex justify-between"><span>CGST @ {gstRate / 2}%</span><span>{formatCurrency(half, { decimals: true })}</span></div>
            <div className="flex justify-between"><span>SGST @ {gstRate / 2}%</span><span>{formatCurrency(gst - half, { decimals: true })}</span></div>
            <div className="flex justify-between"><span>Total GST</span><span>{formatCurrency(gst, { decimals: true })}</span></div>
            {Number(invoice.discount) > 0 ? <div className="flex justify-between"><span>Discount</span><span>− {formatCurrency(invoice.discount, { decimals: true })}</span></div> : null}
            <div className="mt-2 flex justify-between bg-[#0e4f4a] px-3 py-1.5 font-semibold text-white"><span>Total</span><span>{formatCurrency(invoice.grandTotal, { decimals: true })}</span></div>
          </div>
        </div>
      </div>
    </div>
  )
}
