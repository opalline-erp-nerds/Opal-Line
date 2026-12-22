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
  subtotal: number | null
  gstAmount: number | null
  discount: number | null
  grandTotal: number | null
  items: Array<{ product: string | null; huid: string | null; qty: number | null; weight: number | null; amount: number | null }>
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
  return (
    <div className="mx-auto max-w-2xl px-4 py-8">
      <div className="overflow-hidden rounded-lg border bg-white text-slate-900 shadow-sm">
        <div className="flex items-start justify-between bg-[#0f6b56] px-5 py-4 text-white">
          <div>
            <div className="text-lg font-semibold tracking-wide">{invoice.businessName || 'OPAL LINE JEWELS'}</div>
            <div className="text-xs opacity-90">FINE SILVER</div>
          </div>
          <div className="text-right text-xs">
            {invoice.businessGstin ? <div>GSTIN {invoice.businessGstin}</div> : null}
            {invoice.businessAddress ? <div>{invoice.businessAddress}</div> : null}
          </div>
        </div>
        <div className="px-5 py-4">
          <div className="mb-3 flex items-center justify-between text-sm">
            <div className="font-semibold tracking-widest">{invoice.billType === 'estimate' ? 'ESTIMATE' : 'TAX INVOICE'}</div>
            <div>{invoice.number}</div>
          </div>
          <div className="mb-3 text-sm">Billed to: {invoice.customer || 'Walk-in customer'}</div>
          <table className="w-full text-sm">
            <thead>
              <tr className="bg-[#0f6b56] text-left text-white">
                <th className="px-2 py-1.5">#</th>
                <th className="px-2 py-1.5">Product</th>
                <th className="px-2 py-1.5">HUID</th>
                <th className="px-2 py-1.5 text-right">Net wt</th>
                <th className="px-2 py-1.5 text-right">Amount</th>
              </tr>
            </thead>
            <tbody>
              {invoice.items.map((item, i) => (
                <tr key={`${item.product}-${i}`} className="border-b">
                  <td className="px-2 py-1.5">{i + 1}</td>
                  <td className="px-2 py-1.5">{item.product}</td>
                  <td className="px-2 py-1.5">{item.huid}</td>
                  <td className="px-2 py-1.5 text-right">{Number(item.weight ?? 0).toFixed(2)}</td>
                  <td className="px-2 py-1.5 text-right">{formatCurrency(item.amount, { decimals: true })}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="mt-3 text-right text-sm">
            <div>CGST {formatCurrency(half, { decimals: true })} · SGST {formatCurrency(gst - half, { decimals: true })} · Discount − {formatCurrency(invoice.discount, { decimals: true })}</div>
            <div className="mt-2 inline-block bg-[#0f6b56] px-3 py-1.5 font-semibold text-white">Total {formatCurrency(invoice.grandTotal, { decimals: true })}</div>
          </div>
        </div>
      </div>
    </div>
  )
}
