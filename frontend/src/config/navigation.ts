import {
  Activity,
  ArrowLeftRight,
  Calculator,
  FileSpreadsheet,
  BarChart3,
  QrCode,
  ScanLine,
  BookOpen,
  Boxes,
  Building2,
  DatabaseBackup,
  FileText,
  Gem,
  Gift,
  HandCoins,
  KanbanSquare,
  Landmark,
  Layers,
  LayoutDashboard,
  ListOrdered,
  Package,
  PackagePlus,
  Plug,
  PackageSearch,
  PackageX,
  Receipt,
  RefreshCcw,
  Server,
  Settings,
  ShoppingBag,
  ShoppingCart,
  Sparkles,
  ScrollText,
  Tags,
  TrendingUp,
  Truck,
  Undo2,
  UserCog,
  Users,
  Upload,
  UsersRound,
  Wallet,
  Warehouse,
  type LucideIcon,
} from 'lucide-react'

export interface NavItem {
  title: string
  path: string
  icon: LucideIcon
  badge?: string
}

export interface NavSection {
  /** Sidebar heading. The sidebar renders only these, never `items`. */
  label: string
  /** Entry page of the section — where a section with no visible items links. */
  path: string
  /** Icon shown beside the heading in the sidebar. */
  icon: LucideIcon
  /** The pages of the section, rendered as the pill bar under each page title. */
  items: NavItem[]
}

/**
 * Single source of truth for both navigation surfaces:
 *   - the sidebar shows one heading per section,
 *   - `SectionPills` renders the section's `items` under the page title.
 *
 * 'Main' from the old sidebar is gone; its three pages are the Dashboard
 * section's items so no page or URL was dropped.
 */
export const navSections: NavSection[] = [
  {
    label: 'Dashboard',
    path: '/',
    icon: LayoutDashboard,
    items: [
      { title: 'Dashboard', path: '/', icon: LayoutDashboard },
      { title: 'Owner Insights', path: '/owner-insights', icon: BarChart3 },
      { title: 'Silver Rate', path: '/silver-rate', icon: Tags },
    ],
  },
  {
    label: 'Sales',
    path: '/sales/invoices',
    icon: FileText,
    items: [
      { title: 'Sales Invoices', path: '/sales/invoices', icon: FileText },
      { title: 'Quotations', path: '/sales/quotations', icon: FileSpreadsheet },
      { title: 'Sales Orders', path: '/sales/orders', icon: ListOrdered },
      { title: 'Order Pipeline', path: '/sales/pipeline', icon: KanbanSquare },
      { title: 'Dispatch', path: '/sales/dispatch', icon: Truck },
      { title: 'Customers', path: '/sales/customers', icon: Users },
      { title: 'Loyalty', path: '/sales/loyalty', icon: Gift },
      { title: 'Returns', path: '/sales/returns', icon: Undo2 },
      { title: 'Bookings', path: '/sales/bookings', icon: ShoppingBag },
    ],
  },
  {
    label: 'Purchase',
    path: '/purchase/entry',
    icon: ShoppingBag,
    items: [
      { title: 'Purchase Entry', path: '/purchase/entry', icon: FileText },
      { title: 'Purchase Order Entry', path: '/purchase/orders', icon: ShoppingCart },
      { title: 'Purchase Return', path: '/purchase/return', icon: Undo2 },
      { title: 'Purchase Invoice', path: '/purchase/invoices', icon: Receipt },
      { title: 'Purchase Report', path: '/purchase/report', icon: FileSpreadsheet },
    ],
  },
  {
    label: 'Suppliers',
    path: '/suppliers/entry',
    icon: Building2,
    items: [
      { title: 'Supplier Entry', path: '/suppliers/entry', icon: FileText },
      { title: 'Supplier List', path: '/suppliers/list', icon: ListOrdered },
      { title: 'Supplier Ledger', path: '/suppliers/ledger', icon: BookOpen },
      { title: 'Supplier Summary', path: '/suppliers/summary', icon: BarChart3 },
    ],
  },
  {
    // The catalogue is its own section (like Sales and Purchase): products,
    // categories and labels are edited together and are not stock operations.
    // Permissions still understand the old `/inventory/...` URLs, which
    // redirect here, so every saved role keeps working.
    label: 'Products',
    path: '/products',
    icon: Gem,
    items: [
      { title: 'Add product', path: '/products/new', icon: PackagePlus },
      { title: 'Product list', path: '/products', icon: Gem },
      { title: 'Collections & categories', path: '/products/collections', icon: Layers },
      { title: 'QR labels', path: '/products/labels', icon: QrCode },
    ],
  },
  {
    label: 'Inventory',
    path: '/inventory/stock',
    icon: Boxes,
    items: [
      { title: 'Stock Overview', path: '/inventory/stock', icon: Boxes },
      { title: 'Stock Transfer', path: '/inventory/transfers', icon: ArrowLeftRight },
      { title: 'Stock Locations', path: '/inventory/locations', icon: Warehouse },
      { title: 'Low Stock Alert', path: '/inventory/low-stock', icon: PackageX },
      { title: 'Scan Stock Count', path: '/inventory/stock-count', icon: ScanLine },
      { title: 'Stock Running', path: '/inventory/stock-running', icon: TrendingUp },
    ],
  },
  {
    label: 'Accounts',
    path: '/accounts/accounting',
    icon: Wallet,
    items: [
      { title: 'Double-Entry Accounting', path: '/accounts/accounting', icon: Calculator },
      { title: 'Expenses', path: '/accounts/expenses', icon: Wallet },
      { title: 'Payments', path: '/accounts/payments', icon: HandCoins },
      { title: 'Bank Accounts', path: '/accounts/bank', icon: Landmark },
      { title: 'Ledger', path: '/accounts/ledger', icon: BookOpen },
      { title: 'Import Data', path: '/accounts/import', icon: Upload },
    ],
  },
  {
    label: 'Reports',
    path: '/reports/business',
    icon: BarChart3,
    items: [
      { title: 'Business Reports', path: '/reports/business', icon: BarChart3 },
      { title: 'Day Book', path: '/reports/day-book', icon: BookOpen },
      { title: 'GST Reports', path: '/reports/gst', icon: Receipt },
      { title: 'HSN Summary', path: '/reports/hsn', icon: FileSpreadsheet },
      { title: 'Sales Analysis', path: '/reports/sales', icon: TrendingUp },
      { title: 'Inventory Reports', path: '/reports/inventory', icon: PackageSearch },
      { title: 'Outstanding Dues', path: '/reports/dues', icon: HandCoins },
      { title: 'Supplier Dues', path: '/reports/supplier-dues', icon: Building2 },
    ],
  },
  {
    label: 'Shopify',
    path: '/shopify/dashboard',
    icon: Sparkles,
    items: [
      { title: 'Shopify Dashboard', path: '/shopify/dashboard', icon: Sparkles },
      { title: 'Orders Sync', path: '/shopify/orders', icon: ListOrdered },
      { title: 'Products Sync', path: '/shopify/products', icon: Package },
      { title: 'Sync Compare', path: '/shopify/compare', icon: ArrowLeftRight },
      { title: 'Inventory Sync', path: '/shopify/inventory', icon: Boxes },
      { title: 'Customers Sync', path: '/shopify/customers', icon: UsersRound },
      { title: 'Price Sync', path: '/shopify/price', icon: Tags },
      { title: 'Sync Logs', path: '/shopify/logs', icon: RefreshCcw },
      { title: 'Data Import', path: '/shopify/data-import', icon: Upload },
    ],
  },
  {
    label: 'System',
    path: '/system/users',
    icon: Settings,
    items: [
      { title: 'Users & Roles', path: '/system/users', icon: UserCog },
      { title: 'Backup & Restore', path: '/system/backup', icon: DatabaseBackup },
      { title: 'System Status', path: '/system/status', icon: Server },
      { title: 'App Updates', path: '/system/updates', icon: RefreshCcw },
      { title: 'Settings', path: '/system/settings', icon: Settings },
      { title: 'Print Designer', path: '/system/print-designer', icon: FileText },
      { title: 'Connections', path: '/system/connections', icon: Plug },
      { title: 'Notifications', path: '/system/notifications', icon: Settings },
      { title: 'Notification Log', path: '/system/notification-log', icon: ScrollText },
      { title: 'Audit Logs', path: '/system/audit', icon: Activity },
      { title: 'Activity Log', path: '/system/activity', icon: ScrollText },
    ],
  },
]

/** True when `path` (or one of its child routes) is the current page. */
export function isNavItemActive(pathname: string, path: string): boolean {
  if (path === '/') return pathname === '/'
  return pathname === path || pathname.startsWith(`${path}/`)
}

/**
 * The section owning the current page, found by the longest matching item
 * path so detail routes (`/sales/invoices/:id`) and nested paths light up the
 * right heading and pill bar.
 */
export function sectionForPath(pathname: string): NavSection | undefined {
  let match: NavSection | undefined
  let matchLength = -1
  for (const section of navSections) {
    for (const item of section.items) {
      if (isNavItemActive(pathname, item.path) && item.path.length > matchLength) {
        match = section
        matchLength = item.path.length
      }
    }
  }
  return match
}
