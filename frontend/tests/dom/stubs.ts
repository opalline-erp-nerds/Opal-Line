import type { Customer, Product, SilverRate } from '@/types'

/**
 * Stand-ins for the three modules `ManualInvoiceDialog` reaches out to, so the
 * real component can be mounted in a browser with NO backend behind it:
 *
 *   - `@/lib/api`               → in-memory catalogue, no network
 *   - `@/components/ui/confirm` → no-op toasts/confirms (nothing to show)
 *   - `@/lib/silver-rate-context` → a provider-less rate, because the dialog
 *     calls `useSilverRate()` which throws outside its provider
 *
 * The dialog code under test — rows, search, the suggestion list and
 * `pickProduct` — is NOT stubbed; only the edges are.
 */

/** The product the test searches for, plus a decoy that must never match. */
const CATALOGUE: Product[] = [
  {
    id: 'p-silver-casket',
    name: 'Silver Antique Casket',
    sku: 'OL-SLV-002',
    category: 'Caskets',
    collection: 'Home page',
    purity: 92.5,
    grossWeight: 13.5,
    stoneWeight: 1,
    netWeight: 12.5,
    makingCharge: 40,
    gst: 3,
    hsn: '7113',
    supplier: '',
    silverRate: 95,
    sellingPrice: 4300,
    status: 'active',
    stock: 7,
  } as unknown as Product,
  {
    id: 'p-zebra-charm',
    name: 'Zebra Charm',
    sku: 'OL-ZEB-001',
    category: 'Charms',
    collection: 'Home page',
    purity: 92.5,
    grossWeight: 4,
    stoneWeight: 0,
    netWeight: 4,
    makingCharge: 25,
    gst: 3,
    hsn: '7113',
    supplier: '',
    silverRate: 95,
    sellingPrice: 900,
    status: 'active',
    stock: 12,
  } as unknown as Product,
]

export const dbApi = {
  getProducts: async (): Promise<Product[]> => CATALOGUE,
  searchProducts: async (query: string): Promise<Product[]> => {
    const q = query.trim().toLowerCase()
    if (!q) return CATALOGUE
    return CATALOGUE.filter((p) => `${p.name} ${p.sku}`.toLowerCase().includes(q))
  },
  searchCustomers: async (_query: string): Promise<Customer[]> => [],
  create: async <T,>(_resource: string, payload: unknown): Promise<T> => payload as T,
}

export const toast = {
  success: () => {},
  error: () => {},
  info: () => {},
}

export const confirmDialog = async (): Promise<boolean> => true

export function useSilverRate(): { rate: SilverRate | null; refresh: () => Promise<void> } {
  return { rate: { rate: 95 } as unknown as SilverRate, refresh: async () => {} }
}
