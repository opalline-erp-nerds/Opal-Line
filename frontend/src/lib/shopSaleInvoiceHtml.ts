import bwipJs from 'bwip-js'
import type { Invoice } from '@/types'
import { formatCurrency } from '@/lib/format'
import { qrSvg } from '@/lib/labelSheet'
import { buildPrintHtml, invoicePrintDoc, mergePrintConfig } from '@/lib/printTemplate'

export type InvoiceShowMode = 'both' | 'qr' | 'barcode' | 'none'

export interface ShopSaleBusiness {
  businessName?: string | null
  businessGstin?: string | null
  businessAddress?: string | null
  businessPhone?: string | null
  businessEmail?: string | null
  purity?: number | null
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

export function barcodeSvg(text: string): string | null {
  if (!text) return null
  try {
    return bwipJs.toSVG({
      bcid: 'code128',
      text,
      scale: 2,
      height: 10,
      includetext: false,
      barcolor: '000000',
      backgroundcolor: 'FFFFFF',
    } as Parameters<typeof bwipJs.toSVG>[0])
  } catch {
    return null
  }
}

function money(value: number | null | undefined): string {
  return formatCurrency(Number(value ?? 0), { decimals: true })
}

function invoiceDate(value: string | null | undefined): string {
  if (!value) return ''
  const d = new Date(value)
  if (Number.isNaN(d.getTime())) return value
  return d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' })
}

function svgDataUrl(svg: string): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`
}

export function publicInvoiceUrl(token: string): string {
  const origin = typeof window !== 'undefined' ? window.location.origin : ''
  return `${origin}/invoice/${token}`
}

function invoiceMarks(invoice: Invoice, show: InvoiceShowMode): { qr: string | null; barcode: string | null } {
  const token = invoice.publicToken || ''
  const qr = (show === 'both' || show === 'qr') && token ? qrSvg(publicInvoiceUrl(token)) : null
  const barcode = (show === 'both' || show === 'barcode') ? barcodeSvg(invoice.number) : null
  return { qr, barcode }
}

/** Full A4 tax invoice used by the manual-order preview, print and PDF. */
export function buildShopSaleA4Html(
  invoice: Invoice,
  opts: {
    show: InvoiceShowMode
    business?: ShopSaleBusiness
    templateConfig?: unknown
  },
): string {
  const { qr, barcode } = invoiceMarks(invoice, opts.show)
  const config = mergePrintConfig(opts.templateConfig)
  const html = buildPrintHtml(
    invoicePrintDoc(invoice, {
      business: {
        businessName: opts.business?.businessName || invoice.businessName,
        businessGstin: opts.business?.businessGstin || invoice.businessGstin || null,
        businessAddress: opts.business?.businessAddress || invoice.businessAddress || null,
        businessPhone: opts.business?.businessPhone || invoice.businessPhone || null,
        businessEmail: opts.business?.businessEmail || invoice.businessEmail || null,
        purity: opts.business?.purity ?? null,
      },
    }),
    {
      ...config,
      showQr: Boolean(qr),
      qrDataUrl: qr ? svgDataUrl(qr) : null,
      qrCaption: 'Scan to view this invoice online',
    },
    { docType: 'invoice', tagline: '92.5 Sterling Silver Jewellery', showImages: false },
  )
  if (!barcode) return html
  const mark = `<style>.invoice-barcode{margin:10px 0 0;text-align:right}.invoice-barcode svg{width:168px;height:36px;display:inline-block}</style><div class="invoice-barcode">${barcode}<div style="font-size:10px">${escapeHtml(invoice.number)}</div></div>`
  return html.replace('</body>', `${mark}</body>`)
}

/** Printable shop-sale invoice. A4 uses the tax-invoice design; 80mm stays a counter roll. */
export function buildShopSaleInvoiceHtml(
  invoice: Invoice,
  opts: {
    mode: 'a4' | '80mm'
    show: InvoiceShowMode
    business?: ShopSaleBusiness
    templateConfig?: unknown
  },
): string {
  if (opts.mode === 'a4') return buildShopSaleA4Html(invoice, opts)
  const bill = invoice.billType === 'estimate' ? 'ESTIMATE' : 'TAX INVOICE'
  const businessName = opts.business?.businessName || invoice.businessName || 'OPAL LINE JEWELS'
  const gstin = opts.business?.businessGstin || invoice.businessGstin || ''
  const address = opts.business?.businessAddress || invoice.businessAddress || ''
  const gst = Number(invoice.gstAmount ?? 0)
  const half = Math.round((gst / 2) * 100) / 100
  const other = Math.round((gst - half) * 100) / 100
  const purity = Number(opts.business?.purity) > 0 ? Number(opts.business?.purity) : 92.5
  const purityText = String(purity <= 100 ? Math.round(purity * 10) : Math.round(purity))
  const rows = (invoice.items ?? [])
    .map(
      (item, i) => `<tr>
        <td>${i + 1}</td>
        <td>${escapeHtml(item.product || '')}<div>${escapeHtml(item.sku || '')}</div></td>
        <td>${escapeHtml([purityText, item.huid ? `HUID ${item.huid}` : ''].filter(Boolean).join(' · '))}</td>
        <td class="num">${Number(item.qty) || 0}</td>
        <td class="num">${Number(item.weight ?? 0).toFixed(2)}</td>
        <td class="num">${money(item.amount)}</td>
      </tr>`,
    )
    .join('')
  const { qr, barcode } = invoiceMarks(invoice, opts.show)
  const marks = [
    qr ? `<div class="qr">${qr}<div>Scan to view this invoice online</div></div>` : '',
    barcode ? `<div class="bc">${barcode}<div>${escapeHtml(invoice.number)}</div></div>` : '',
  ].join('')
  return `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(invoice.number)}</title>
  <style>
    body { font-family: Arial, sans-serif; color: #14352c; margin: 8px; }
    .sheet { max-width: 72mm; margin: 0 auto; }
    .head { background: #0f6b56; color: white; padding: 12px 14px; display: flex; justify-content: space-between; gap: 12px; }
    .brand { font-size: 14px; font-weight: 700; letter-spacing: .04em; }
    .sub { font-size: 11px; opacity: .9; }
    h1 { font-size: 13px; letter-spacing: .12em; margin: 12px 0 4px; }
    table { width: 100%; border-collapse: collapse; font-size: 11px; }
    th { background: #0f6b56; color: white; text-align: left; padding: 6px; }
    td { padding: 6px; border-bottom: 1px solid #e5e7eb; }
    .num { text-align: right; }
    .tot { margin-top: 8px; text-align: right; font-size: 12px; }
    .grand { display: inline-block; background: #0f6b56; color: white; padding: 6px 10px; margin-top: 6px; font-weight: 700; }
    .marks { display: flex; justify-content: space-between; align-items: flex-end; margin-top: 16px; gap: 12px; }
    .qr svg, .bc svg { width: 72px; height: auto; }
    .bc svg { width: 140px; }
    .qr, .bc { font-size: 10px; text-align: center; }
    @media print { body { margin: 0; } }
  </style></head><body><div class="sheet">
    <div class="head"><div><div class="brand">${escapeHtml(businessName)}</div><div class="sub">FINE SILVER</div></div>
    <div class="sub" style="text-align:right">${gstin ? `GSTIN ${escapeHtml(gstin)}<br>` : ''}${escapeHtml(address)}</div></div>
    <h1>${bill}</h1>
    <div style="display:flex;justify-content:space-between;font-size:12px"><span>Billed to: ${escapeHtml(invoice.customer || '')}</span><span>${escapeHtml(invoice.number)} · ${escapeHtml(invoiceDate(invoice.date))}</span></div>
    <table><thead><tr><th>#</th><th>Product</th><th>Purity / HUID</th><th class="num">Qty</th><th class="num">Net wt</th><th class="num">Amount</th></tr></thead><tbody>${rows}</tbody></table>
    <div class="tot">Taxable ${money(invoice.subtotal)} · CGST ${money(half)} · SGST ${money(other)} · Discount − ${money(invoice.discount)}<div class="grand">Total ${money(invoice.grandTotal)}</div></div>
    ${marks ? `<div class="marks">${marks}</div>` : ''}
  </div></body></html>`
}

export function printHtml(html: string): boolean {
  const w = window.open('', '_blank', 'width=900,height=760')
  if (!w) return false
  w.opener = null
  w.document.write(`${html}<script>window.onload=function(){window.focus();window.print();}</script>`)
  w.document.close()
  return true
}
