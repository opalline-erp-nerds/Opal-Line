import { createRoot } from 'react-dom/client'
import { ManualInvoiceDialog } from '@/components/manual-invoice-dialog'

/**
 * Mounts the REAL `ManualInvoiceDialog` — unmodified rows, search and
 * `pickProduct` — into a page Playwright can drive. Only the three edges
 * (`@/lib/api`, `@/components/ui/confirm`, `@/lib/silver-rate-context`) are
 * swapped for `stubs.ts` by the esbuild alias in the spec.
 */
const container = document.getElementById('root')
if (!container) throw new Error('harness: #root is missing from the page')

createRoot(container).render(
  <ManualInvoiceDialog open onOpenChange={() => {}} onCreated={() => {}} />,
)
