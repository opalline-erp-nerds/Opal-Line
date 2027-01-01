export const salesActionsMeta = {
  align: 'right' as const,
  headerClassName: 'px-1.5',
  cellClassName: 'px-1.5',
}

export const salesStickyActionsMeta = {
  align: 'right' as const,
  headerClassName: 'sticky right-0 z-20 bg-muted px-2',
  cellClassName: 'sticky right-0 z-10 bg-card px-2 shadow-[-8px_0_8px_-8px_rgba(15,23,42,0.18)]',
}

export const salesTableHeadClass = 'px-2'
export const salesTableCellClass = 'px-2'

export function SalesKpiStrip({
  items,
}: {
  items: Array<{ label: string; value: string }>
}) {
  return (
    <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
      {items.map((item) => (
        <div key={item.label} className="rounded-xl border border-border/80 bg-card px-4 py-3 shadow-sm">
          <p className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">{item.label}</p>
          <p className="mt-1 text-2xl font-bold tabular-nums tracking-tight text-foreground">{item.value}</p>
        </div>
      ))}
    </div>
  )
}
