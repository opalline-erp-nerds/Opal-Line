const number = new Intl.NumberFormat('en-IN', { maximumFractionDigits: 2 })

const IST_TIMEZONE = 'Asia/Kolkata'

/**
 * Only real 3-letter codes reach Intl (it throws on anything else). An unknown
 * or missing code means "this ERP's own books", which are rupees.
 */
export function currencyCode(value: string | null | undefined): string {
  const code = String(value ?? '').trim().toUpperCase()
  return /^[A-Z]{3}$/.test(code) ? code : 'INR'
}

const currencyFormatters = new Map<string, Intl.NumberFormat>()

function formatterFor(code: string, decimals: boolean): Intl.NumberFormat {
  const key = `${code}:${decimals ? 'd' : 'n'}`
  const cached = currencyFormatters.get(key)
  if (cached) return cached
  let formatter: Intl.NumberFormat
  try {
    formatter = new Intl.NumberFormat(code === 'INR' ? 'en-IN' : 'en-US', {
      style: 'currency',
      currency: code,
      // ₹ for INR and $ for USD; every other currency prints its code (CAD, EUR)
      // because several share the "$" sign and an ERP figure must be
      // unambiguous.
      currencyDisplay: code === 'INR' || code === 'USD' ? 'narrowSymbol' : 'code',
      maximumFractionDigits: 2,
      minimumFractionDigits: decimals ? 2 : 0,
    })
  } catch {
    // Not a currency Intl knows — show the code rather than a wrong symbol.
    formatter = new Intl.NumberFormat(code === 'INR' ? 'en-IN' : 'en-US', {
      maximumFractionDigits: 2,
      minimumFractionDigits: decimals ? 2 : 0,
    })
  }
  currencyFormatters.set(key, formatter)
  return formatter
}

/**
 * Format money in its OWN currency.
 *
 * `currency` is the ISO code of the amount as stored (from the Shopify order);
 * amounts are never converted here. Omitting it keeps the ERP default (INR), so
 * every existing caller behaves exactly as before.
 */
export function formatCurrency(
  value: number | null | undefined,
  opts?: { decimals?: boolean; compact?: boolean; currency?: string | null },
) {
  if (value == null || !Number.isFinite(value)) return '—'
  const code = currencyCode(opts?.currency)
  if (opts?.compact) {
    // The compact form is rupee-shaped (lakh/crore); other currencies just
    // print in full so a USD figure is never labelled with ₹.
    return code === 'INR' ? compactCurrency(value) : formatterFor(code, false).format(value)
  }
  return formatterFor(code, Boolean(opts?.decimals)).format(value)
}

export function formatNumber(value: number | null | undefined) {
  if (value == null || !Number.isFinite(value)) return '—'
  return number.format(value)
}

export function formatWeight(value: number | null | undefined, opts?: { decimals?: number }) {
  // A 0 weight is not a real measurement — on imported or quoted items it
  // means "weight never captured". Show it as unknown rather than "0.00 gm".
  if (value == null || !Number.isFinite(value) || value === 0) return '—'
  const dec = opts?.decimals ?? 2
  return `${value.toLocaleString('en-IN', {
    minimumFractionDigits: dec,
    maximumFractionDigits: dec,
  })} gm`
}

export function formatPieces(value: number | null | undefined) {
  if (value == null || !Number.isFinite(value)) return '—'
  return `${number.format(value)} pcs`
}

function normalizeTimestamp(str: string): string {
  const s = str.trim()
  if (/(?:Z|[+-]\d{2}:?\d{2})$/i.test(s)) return s
  const body = s.includes('T') ? s : s.replace(' ', 'T')
  if (/^\d{4}-\d{2}-\d{2}$/.test(body)) return `${body}T00:00:00Z`
  return `${body}Z`
}

function toDate(date: Date | string | null | undefined): Date | null {
  if (date == null) return null
  const d = typeof date === 'string' ? new Date(normalizeTimestamp(date)) : date
  return Number.isNaN(d.getTime()) ? null : d
}

const istDateKeyFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: IST_TIMEZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
})

export function istDateKey(date: Date | string | null | undefined): string {
  const d = toDate(date)
  if (!d) return ''
  return istDateKeyFormatter.format(d)
}

export function todayIST(): string {
  return istDateKey(new Date())
}

/**
 * Inclusive first and last IST calendar day of a `YYYY-MM` month key.
 *
 * The last day is computed (April → 30, February → 28/29) instead of assumed
 * to be the 31st: `2026-11-31` is not a real date, and Postgres rejects it,
 * which used to turn the Bank Accounts month summary into a 500.
 */
export function istMonthBounds(key: string): { dateFrom: string; dateTo: string } | null {
  const match = /^(\d{4})-(\d{2})$/.exec(String(key ?? '').trim())
  if (!match) return null
  const year = Number(match[1])
  const month = Number(match[2])
  if (month < 1 || month > 12) return null
  // Day 0 of the next month is the last day of this one.
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate()
  const prefix = `${match[1]}-${match[2]}`
  return {
    dateFrom: `${prefix}-01`,
    dateTo: `${prefix}-${String(lastDay).padStart(2, '0')}`,
  }
}

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000

export function nowLocal(): string {
  return new Date(Date.now() + IST_OFFSET_MS).toISOString().replace('Z', '+05:30')
}

export function monthKeyIST(value: Date | string | null | undefined): string {
  if (value == null || String(value).trim() === '') return ''
  const d = toDate(value)
  if (!d) return ''
  return new Date(d.getTime() + IST_OFFSET_MS).toISOString().slice(0, 7)
}

export function monthLabel(key: string): string {
  const match = /^(\d{4})-(\d{2})$/.exec(String(key))
  if (!match) return key
  const year = Number(match[1])
  const month = Number(match[2])
  if (!Number.isFinite(year) || month < 1 || month > 12) return key
  return new Date(Date.UTC(year, month - 1, 1)).toLocaleDateString('en-IN', {
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  })
}

export function ageInDays(value: string | null | undefined): number {
  const day = istDateKey(value)
  if (!day) return 0
  const start = Date.parse(`${day}T00:00:00Z`)
  const end = Date.parse(`${todayIST()}T00:00:00Z`)
  if (!Number.isFinite(start) || !Number.isFinite(end)) return 0
  return Math.max(0, Math.round((end - start) / 86_400_000))
}

const SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/** Chart axis/tooltip label for a saved rate timestamp or IST calendar day. */
export function rateAxisLabel(value: string | null | undefined): string {
  const s = String(value ?? '')
  if (!s.includes('T')) return rateDayLabel(s)
  const d = toDate(s)
  if (!d) return s
  return d.toLocaleString('en-IN', {
    timeZone: IST_TIMEZONE,
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  })
}

/** Chart axis/tooltip label for an IST calendar day: "2026-10-05" → "5 Oct". */
export function rateDayLabel(isoDay: string): string {
  const [, m, d] = String(isoDay).split('-')
  const month = SHORT_MONTHS[Number(m) - 1]
  if (!month || !d) return String(isoDay)
  return `${Number(d)} ${month}`
}

export function formatDate(date: Date | string | null | undefined) {
  const d = toDate(date)
  if (!d) return '—'
  return d.toLocaleDateString('en-IN', {
    timeZone: IST_TIMEZONE,
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  })
}

export function formatDateTime(date: Date | string | null | undefined) {
  const d = toDate(date)
  if (!d) return '—'
  return d.toLocaleDateString('en-IN', {
    timeZone: IST_TIMEZONE,
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  })
}

export function formatTime(date: Date | string | null | undefined) {
  const d = toDate(date)
  if (!d) return '—'
  return d.toLocaleTimeString('en-IN', { timeZone: IST_TIMEZONE, hour: '2-digit', minute: '2-digit', hour12: true })
}

export function compactCurrency(value: number | null | undefined) {
  if (value == null || !Number.isFinite(value)) return '—'
  const abs = Math.abs(value)
  const sign = value < 0 ? '-' : ''
  if (abs >= 10000000) return `${sign}₹${(abs / 10000000).toFixed(2)}Cr`
  if (abs >= 100000) return `${sign}₹${(abs / 100000).toFixed(2)}L`
  if (abs >= 1000) return `${sign}₹${(abs / 1000).toFixed(1)}k`
  return `${sign}₹${Math.round(abs)}`
}

export function formatPercent(value: number | null | undefined, opts?: { signed?: boolean; decimals?: number }) {
  if (value == null || !Number.isFinite(value)) return '—'
  const dec = opts?.decimals ?? 2
  const prefix = opts?.signed && value > 0 ? '+' : ''
  return `${prefix}${value.toFixed(dec)}%`
}
