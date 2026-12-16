import { navSections } from '@/config/navigation'
import type { ModulePermission, PermissionAction, Permissions, SectionPermission } from '@/types'

export const MODULES: Array<{ key: string; label: string; description: string }> = [
  { key: 'dashboard', label: 'Dashboard', description: 'Home dashboard and KPIs' },
  { key: 'silver-rate', label: 'Silver Rate', description: 'View and update silver rate' },
  { key: 'sales', label: 'Sales', description: 'Invoices, orders, customers and returns' },
  { key: 'purchase', label: 'Purchase', description: 'Purchase orders, invoices, suppliers and returns' },
  { key: 'products', label: 'Products', description: 'Product catalogue, categories and QR labels' },
  { key: 'inventory', label: 'Inventory', description: 'Stock levels, transfers, locations and stock counts' },
  { key: 'accounts', label: 'Accounts', description: 'Expenses, payments, bank accounts and ledger' },
  { key: 'reports', label: 'Reports', description: 'Business, GST, sales and inventory reports' },
  { key: 'shopify', label: 'Shopify', description: 'Shopify sync, price and inventory push' },
  { key: 'system', label: 'System', description: 'Users & roles, settings and audit logs' },
]

export const ACTIONS: Array<{ key: PermissionAction; label: string; hint: string }> = [
  { key: 'view', label: 'View', hint: 'See the module' },
  { key: 'create', label: 'Add', hint: 'Create records' },
  { key: 'edit', label: 'Edit', hint: 'Modify records' },
  { key: 'delete', label: 'Delete', hint: 'Remove records' },
]

export interface PageSection {
  module: string
  path: string
  label: string
}

const PATH_MODULE: Array<{ prefix: string; module: string }> = [
  { prefix: '/silver-rate', module: 'silver-rate' },
  { prefix: '/sales', module: 'sales' },
  { prefix: '/purchase', module: 'purchase' },
  { prefix: '/suppliers', module: 'purchase' },
  { prefix: '/products', module: 'products' },
  { prefix: '/inventory', module: 'inventory' },
  { prefix: '/accounts', module: 'accounts' },
  { prefix: '/reports', module: 'reports' },
  { prefix: '/shopify', module: 'shopify' },
  { prefix: '/system', module: 'system' },
  { prefix: '/', module: 'dashboard' },
]

/** One row per tab. Silver Rate stays on its own module even though its tab sits under Dashboard. */
export const PAGE_SECTIONS: PageSection[] = navSections.flatMap((section) =>
  section.items.map((item) => ({
    module: moduleForPath(item.path),
    path: item.path,
    label: item.title,
  })),
)

export function pagesForModule(moduleKey: string): PageSection[] {
  return PAGE_SECTIONS.filter((page) => page.module === moduleKey)
}

export function moduleForPath(path: string): string {
  const entry = PATH_MODULE.find((p) => path.startsWith(p.prefix))
  return entry?.module ?? 'dashboard'
}

/** The canonical entry path for a module ('/' for dashboard, '/sales', …). */
export function pathForModule(moduleKey: string): string {
  return PATH_MODULE.find((p) => p.module === moduleKey)?.prefix ?? '/'
}

export function emptyPermissions(): Permissions {
  const out: Permissions = {}
  for (const m of MODULES) out[m.key] = { view: false, create: false, edit: false, delete: false }
  return out
}

/**
 * The stored permissions cell for a module.
 *
 * Products used to live inside Inventory, so a role saved before that section
 * existed has no `products` cell at all. Those roles fall back to their
 * inventory flags — otherwise moving the catalogue to its own module would
 * silently lock every non-super-admin out of products. An explicit products
 * cell (even an all-false one a super admin chose) always wins.
 */
function cellFor(perms: Permissions | null | undefined, moduleKey: string): ModulePermission | undefined {
  const cell = perms?.[moduleKey]
  if (!cell && moduleKey === 'products') return perms?.inventory
  return cell
}

export function can(perms: Permissions | null | undefined, moduleKey: string, action: PermissionAction): boolean {
  // '*' is the full-access marker the auth provider sets for Super Admin when
  // the permissions API is unreachable; without it the fallback locked the
  // super admin out of every module instead of granting them.
  if (perms?.['*']?.[action]) return true
  return Boolean(cellFor(perms, moduleKey)?.[action])
}

function blankCell(): ModulePermission {
  return { view: false, create: false, edit: false, delete: false }
}

/** Longest tab path that owns this URL, so a detail page follows its list. */
export function sectionPathFor(pathname: string): string | null {
  const matches = PAGE_SECTIONS.filter((page) =>
    page.path === '/' ? pathname === '/' : pathname === page.path || pathname.startsWith(`${page.path}/`),
  )
  matches.sort((a, b) => b.path.length - a.path.length)
  return matches[0]?.path ?? null
}

function shownSection(cell: ModulePermission | undefined, path: string): SectionPermission {
  const parent = cell ?? blankCell()
  return cell?.sections?.[path] ?? {
    view: Boolean(parent.view),
    create: Boolean(parent.create),
    edit: Boolean(parent.edit),
    delete: Boolean(parent.delete),
  }
}

/**
 * A page with no saved row follows its module. A saved row can only narrow
 * that module: the module flag still has to be on, because the API checks it.
 */
export function pageAllows(perms: Permissions | null | undefined, pathname: string, action: PermissionAction): boolean {
  if (perms?.['*']?.[action]) return true
  const moduleKey = moduleForPath(pathname)
  if (!can(perms, moduleKey, action)) return false
  const path = sectionPathFor(pathname)
  if (!path) return true
  const section = cellFor(perms, moduleKey)?.sections?.[path]
  if (!section) return true
  return Boolean(section[action])
}

/** Fill every page from the flags already on screen so the first Save stores them. */
export function materializePermissions(permissions: Permissions): Permissions {
  const out: Permissions = {}
  for (const module of MODULES) {
    // cellFor keeps a legacy role's Inventory flags on the Products card
    // instead of materialising them as "nothing granted".
    const cell = cellFor(permissions, module.key) ?? blankCell()
    const sections: Record<string, SectionPermission> = {}
    for (const page of pagesForModule(module.key)) {
      sections[page.path] = shownSection(cell, page.path)
    }
    out[module.key] = {
      view: Boolean(cell.view),
      create: Boolean(cell.create),
      edit: Boolean(cell.edit),
      delete: Boolean(cell.delete),
      sections,
    }
  }
  return out
}

/** Every module and every page set to the same four flags (Select all / Remove all). */
export function allPermissions(allowed: boolean): Permissions {
  const out: Permissions = {}
  for (const module of MODULES) {
    const sections: Record<string, SectionPermission> = {}
    for (const page of pagesForModule(module.key)) {
      sections[page.path] = { view: allowed, create: allowed, edit: allowed, delete: allowed }
    }
    out[module.key] = { view: allowed, create: allowed, edit: allowed, delete: allowed, sections }
  }
  return out
}

export function applyModuleToggle(permissions: Permissions, moduleKey: string, action: PermissionAction): Permissions {
  const cell = { ...(permissions[moduleKey] ?? blankCell()) }
  const next = cell[action] !== true
  const sections: Record<string, SectionPermission> = {}
  for (const page of pagesForModule(moduleKey)) {
    sections[page.path] = { ...shownSection(cell, page.path), [action]: next }
  }
  return { ...permissions, [moduleKey]: { ...cell, [action]: next, sections } }
}

export function applyPageToggle(permissions: Permissions, moduleKey: string, path: string, action: PermissionAction): Permissions {
  const cell = { ...(permissions[moduleKey] ?? blankCell()) }
  const sections: Record<string, SectionPermission> = {}
  for (const page of pagesForModule(moduleKey)) {
    sections[page.path] = { ...shownSection(cell, page.path) }
  }
  const current = sections[path] ?? shownSection(cell, path)
  const next = !current[action]
  sections[path] = { ...current, [action]: next }
  return {
    ...permissions,
    [moduleKey]: { ...cell, [action]: next ? true : Boolean(cell[action]), sections },
  }
}

export function pageChecked(permissions: Permissions, moduleKey: string, path: string, action: PermissionAction): boolean {
  return shownSection(cellFor(permissions, moduleKey), path)[action]
}

export function hasAnyView(perms: Permissions | null | undefined): boolean {
  if (!perms) return false
  return MODULES.some((m) => perms[m.key]?.view)
}
