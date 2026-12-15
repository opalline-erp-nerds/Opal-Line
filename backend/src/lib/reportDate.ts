const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/

/**
 * Clamp a `YYYY-MM-DD` report filter to a real calendar date.
 *
 * Clients commonly build a month window as `<month>-01` … `<month>-31`. That
 * last value does not exist for 30-day months (or February), and Postgres
 * rejects it with `22008 date/time field value out of range`, which used to
 * turn the whole report request into a 500. A day past the end of the month
 * means "through month end", so it is clamped to the month's last day; values
 * that are not dates at all are ignored (no filter) rather than thrown.
 */
export function normalizeReportDate(value: unknown): string | undefined {
  const raw = String(value ?? '').trim()
  const match = ISO_DATE.exec(raw)
  if (!match) return undefined
  const month = Number(match[2])
  const day = Number(match[3])
  if (month < 1 || month > 12 || day < 1) return undefined
  // Day 0 of the next month is the last day of this one.
  const lastDay = new Date(Date.UTC(Number(match[1]), month, 0)).getUTCDate()
  if (day > lastDay) return `${match[1]}-${match[2]}-${String(lastDay).padStart(2, '0')}`
  return raw
}
