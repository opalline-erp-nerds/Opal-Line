import { ChevronLeft, ChevronRight } from 'lucide-react'
import { Button } from './button'
import { Select } from './select'
import { cn } from '@/lib/utils'
import { PAGE_SIZE_OPTIONS } from '@/lib/pagination'

/**
 * The controls half of the shared table paging: the visible range, a
 * 25 / 50 / 100 per-page picker and Previous / Next. The windowing maths
 * lives in `@/lib/pagination` (`slicePage`), which is what pages call to
 * decide which rows reach the table.
 */
export function TablePagination({
  total,
  page,
  pageSize,
  pageCount,
  onPageChange,
  onPageSizeChange,
  pageSizes = PAGE_SIZE_OPTIONS,
  label = 'records',
  className,
}: {
  total: number
  page: number
  pageSize: number
  pageCount: number
  onPageChange: (page: number) => void
  onPageSizeChange: (pageSize: number) => void
  pageSizes?: readonly number[]
  /** What is being paged, for the aria labels and the range line. */
  label?: string
  className?: string
}) {
  const current = Math.min(Math.max(1, page), Math.max(1, pageCount))
  const from = total === 0 ? 0 : (current - 1) * pageSize + 1
  const to = Math.min(current * pageSize, total)

  return (
    <div
      className={cn('flex flex-wrap items-center justify-between gap-2 pt-1', className)}
      role="navigation"
      aria-label={`${label} pagination`}
    >
      <p className="text-xs text-muted-foreground">
        Showing{' '}
        <span className="font-semibold tabular-nums text-foreground">
          {from}–{to}
        </span>{' '}
        of <span className="font-semibold tabular-nums text-foreground">{total}</span> {label}
      </p>
      <div className="flex items-center gap-2">
        <Select
          className="h-8 w-[104px] text-xs"
          aria-label={`${label} per page`}
          value={String(pageSize)}
          onValueChange={(v) => onPageSizeChange(Number(v))}
          options={pageSizes.map((size) => ({ value: String(size), label: `${size} / page` }))}
        />
        <Button
          size="sm"
          variant="outline"
          className="h-8 px-2"
          onClick={() => onPageChange(current - 1)}
          disabled={current <= 1}
          aria-label={`Previous ${label} page`}
        >
          <ChevronLeft className="h-3.5 w-3.5" /> Previous
        </Button>
        <span className="text-xs tabular-nums text-muted-foreground">
          Page {current} of {Math.max(1, pageCount)}
        </span>
        <Button
          size="sm"
          variant="outline"
          className="h-8 px-2"
          onClick={() => onPageChange(current + 1)}
          disabled={current >= Math.max(1, pageCount)}
          aria-label={`Next ${label} page`}
        >
          Next <ChevronRight className="h-3.5 w-3.5" />
        </Button>
      </div>
    </div>
  )
}
