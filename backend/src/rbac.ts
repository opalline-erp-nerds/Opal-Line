import { eq } from 'drizzle-orm'
import type { NextFunction, Request, Response } from 'express'
import { db, schema } from './db/client'
import type { ModulePermission, PermissionAction, Permissions, RbacModule, SectionPermission, UserPermissions } from './types'
import { logger } from './logger'

export const MODULES: RbacModule[] = [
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

export const MODULE_KEYS = MODULES.map((m) => m.key)

/**
 * Pages that can be granted inside a module. A stored role that omits
 * `sections` still treats every page as the module flags. Unknown paths are
 * dropped on save so the JSON cannot grow arbitrary keys.
 */
export const SECTION_PATHS: Record<string, readonly string[]> = {
  dashboard: ['/', '/owner-insights'],
  'silver-rate': ['/silver-rate'],
  sales: ['/sales/invoices', '/sales/quotations', '/sales/orders', '/sales/pipeline', '/sales/dispatch', '/sales/customers', '/sales/loyalty', '/sales/returns', '/sales/bookings', '/sales/labels'],
  purchase: ['/purchase/entry', '/purchase/orders', '/purchase/return', '/purchase/invoices', '/purchase/report', '/suppliers/entry', '/suppliers/list', '/suppliers/ledger', '/suppliers/summary'],
  products: ['/products', '/products/new', '/products/collections', '/products/labels'],
  // Kept so every role saved before the catalogue moved to its own module still
  // sanitises its old page grants instead of losing them on the next save.
  inventory: ['/inventory/products', '/inventory/collections', '/inventory/stock', '/inventory/transfers', '/inventory/locations', '/inventory/barcode', '/inventory/low-stock', '/inventory/stock-count', '/inventory/stock-running'],
  accounts: ['/accounts/accounting', '/accounts/expenses', '/accounts/payments', '/accounts/bank', '/accounts/ledger', '/accounts/import'],
  reports: ['/reports/business', '/reports/day-book', '/reports/gst', '/reports/hsn', '/reports/sales', '/reports/inventory', '/reports/dues', '/reports/supplier-dues'],
  shopify: ['/shopify/dashboard', '/shopify/orders', '/shopify/products', '/shopify/compare', '/shopify/inventory', '/shopify/customers', '/shopify/price', '/shopify/logs', '/shopify/data-import'],
  system: ['/system/users', '/system/backup', '/system/status', '/system/updates', '/system/settings', '/system/print-designer', '/system/connections', '/system/notifications', '/system/notification-log', '/system/audit', '/system/activity'],
}

const ACTIONS: PermissionAction[] = ['view', 'create', 'edit', 'delete']

function sectionFlags(value: unknown): SectionPermission | null {
  if (!value || typeof value !== 'object') return null
  const cell = value as Record<string, unknown>
  return {
    view: Boolean(cell.view),
    create: Boolean(cell.create),
    edit: Boolean(cell.edit),
    delete: Boolean(cell.delete),
  }
}

/** Keep the nine modules and, when present, only the known pages under each. */
export function sanitizePermissions(value: unknown): Permissions {
  const out = emptyPermissions()
  if (!value || typeof value !== 'object') return out
  for (const key of MODULE_KEYS) {
    const cell = (value as Record<string, unknown>)[key]
    const flags = sectionFlags(cell)
    if (!flags) continue
    const sections: Record<string, SectionPermission> = {}
    const rawSections = (cell as { sections?: unknown }).sections
    if (rawSections && typeof rawSections === 'object') {
      for (const path of SECTION_PATHS[key] ?? []) {
        const page = sectionFlags((rawSections as Record<string, unknown>)[path])
        if (page) sections[path] = page
      }
    }
    out[key] = Object.keys(sections).length > 0 ? { ...flags, sections } : flags
  }
  return out
}

const all: ModulePermission = { view: true, create: true, edit: true, delete: true }

export const emptyPermissions = (): Permissions => {
  const out: Permissions = {}
  for (const m of MODULES) out[m.key] = { view: false, create: false, edit: false, delete: false }
  return out
}

/**
 * Default module permissions for a role.
 *
 * Only the Super Admin role ships with access. Every other role starts with
 * no modules at all: a super admin turns modules on per user (Users & Roles →
 * Permissions) or per custom role. The old per-role templates (Admin =
 * everything, Manager = sales + inventory, …) handed every new user broad
 * access without anyone deciding it, which is exactly what this removes.
 */
export function defaultRolePermissions(name: string): Permissions {
  const p = emptyPermissions()
  if (name === 'Super Admin') {
    for (const m of MODULES) p[m.key] = { ...all }
  }
  return p
}

export function mergePermissions(rolePermissions: Permissions, overrides: Permissions | null): Permissions {
  const out = emptyPermissions()
  for (const m of MODULES) {
    const base = rolePermissions[m.key] ?? { view: false, create: false, edit: false, delete: false }
    const ov = overrides?.[m.key]
    const view = ov?.view ?? base.view
    const create = ov?.create ?? base.create
    const edit = ov?.edit ?? base.edit
    const del = ov?.delete ?? base.delete
    const paths = new Set([
      ...Object.keys(base.sections ?? {}),
      ...Object.keys(ov?.sections ?? {}),
    ])
    if (paths.size === 0) {
      out[m.key] = { view, create, edit, delete: del }
      continue
    }
    const sections: Record<string, SectionPermission> = {}
    for (const path of paths) {
      const fromRole = base.sections?.[path]
      const fromUser = ov?.sections?.[path]
      const page: SectionPermission = { view, create, edit, delete: del }
      for (const action of ACTIONS) {
        page[action] = fromUser?.[action] ?? fromRole?.[action] ?? page[action]
      }
      sections[path] = page
    }
    out[m.key] = { view, create, edit, delete: del, sections }
  }
  return out
}

export async function getRoleByName(name: string) {
  if (!db) return null
  const [row] = await db.select().from(schema.roles).where(eq(schema.roles.name, name)).limit(1)
  return row ?? null
}

export async function computeUserPermissions(userId: string): Promise<UserPermissions | null> {
  if (!db) return null
  const [user] = await db.select().from(schema.users).where(eq(schema.users.id, userId)).limit(1)
  if (!user) return null
  // A Super Admin has full access by definition: neither the stored role row
  // nor a personal override may ever narrow it (self-lockout guard — module
  // grants are this role's decisions to make, not its own constraints).
  if (user.role === 'Super Admin') {
    const full = defaultRolePermissions('Super Admin')
    return { userId: user.id, role: user.role, rolePermissions: full, overrides: null, effective: full }
  }
  const role = await getRoleByName(user.role)
  const rolePermissions: Permissions = (role?.permissions as Permissions | null) ?? defaultRolePermissions(user.role)
  const overrides = (user.permissions as Permissions | null) ?? null
  const effective = mergePermissions(rolePermissions, overrides)
  return { userId: user.id, role: user.role, rolePermissions, overrides, effective }
}

/** True when the user's role is Super Admin. */
export async function isSuperAdminUser(userId: string): Promise<boolean> {
  if (!db) return false
  const [user] = await db.select({ role: schema.users.role }).from(schema.users).where(eq(schema.users.id, userId)).limit(1)
  return user?.role === 'Super Admin'
}

/** True when a role grants any module (its stored snapshot or its defaults). */
export async function roleGrantsAnyModule(roleName: string): Promise<boolean> {
  const role = await getRoleByName(roleName)
  const perms: Permissions = (role?.permissions as Permissions | null) ?? defaultRolePermissions(roleName)
  return MODULE_KEYS.some(
    (k) => perms[k]?.view || perms[k]?.create || perms[k]?.edit || perms[k]?.delete,
  )
}

/**
 * Module access is the super admin's call: only a Super Admin may switch a
 * module on for a user, define a role that carries permissions, or hand out
 * the Super Admin role itself. Everything else in the system module (creating
 * plain users, resetting passwords, …) stays with requirePermission('system', …).
 */
export function requireSuperAdmin(req: Request, res: Response, next: NextFunction) {
  const userId = req.userId
  if (!userId) {
    res.status(401).json({ error: 'Not authenticated' })
    return
  }
  if (!db) {
    res.status(503).json({ error: 'Database unavailable, cannot verify permissions' })
    return
  }
  isSuperAdminUser(userId)
    .then((ok) => {
      if (!ok) {
        res.status(403).json({ error: 'Only a super admin can manage module access' })
        return
      }
      next()
    })
    .catch((err) => {
      logger.error({ err: { message: err.message } }, 'Super admin check failed')
      res.status(500).json({ error: 'Permission check failed' })
    })
}

/**
 * A saved page row narrows its module; a module with no rows keeps the
 * module-only behaviour. The module flag is always required first, because
 * every route still checks it.
 */
export function sectionAllows(
  perms: Permissions,
  moduleKey: string,
  pagePath: string,
  action: PermissionAction,
): boolean {
  if (!perms[moduleKey]?.[action]) return false
  const section = perms[moduleKey]?.sections?.[pagePath]
  if (!section) return true
  return Boolean(section[action])
}

/** Module grant plus, when a saved row exists for `pagePath`, that page's grant. */
function guardWith(check: (perms: UserPermissions) => boolean) {
  return async (req: Request, res: Response, next: NextFunction) => {
    const userId = req.userId
    if (!userId) {
      res.status(401).json({ error: 'Not authenticated' })
      return
    }
    if (!db) {
      res.status(503).json({ error: 'Database unavailable, cannot verify permissions' })
      return
    }
    let perms: UserPermissions | null
    try {
      perms = await computeUserPermissions(userId)
    } catch (err) {
      // A failed lookup is a storage problem, not a dead session. Answering
      // 401 here made the client treat a database blip as a logout; 503 keeps
      // the session intact and lets the request be retried.
      logger.error({ err: { message: err instanceof Error ? err.message : String(err) } }, 'RBAC permission check failed')
      res.status(503).json({ error: 'Database unavailable, cannot verify permissions' })
      return
    }
    if (!perms) {
      res.status(401).json({ error: 'User not found' })
      return
    }
    if (!check(perms)) {
      res.status(403).json({ error: 'Access denied' })
      return
    }
    next()
  }
}

function permissionGuard(moduleKey: string | readonly string[], action: PermissionAction, pagePath?: string) {
  const keys = typeof moduleKey === 'string' ? [moduleKey] : [...moduleKey]
  return guardWith((perms) =>
    pagePath
      ? keys.some((key) => sectionAllows(perms.effective, key, pagePath, action))
      : keys.some((key) => Boolean(perms.effective[key]?.[action])),
  )
}

export function requirePermission(moduleKey: string, action: PermissionAction) {
  return permissionGuard(moduleKey, action)
}

/**
 * Passes when the user holds `action` on ANY of the listed modules.
 *
 * The catalogue moved from Inventory to its own Products module; both grants
 * are accepted on the product routes so a role saved before the split keeps
 * creating and editing products, while a new catalogue-only role works too.
 */
export function requireAnyPermission(moduleKeys: readonly string[], action: PermissionAction) {
  return permissionGuard(moduleKeys, action)
}

/**
 * Passes when the caller holds ANY of the listed module/action pairs.
 *
 * Used where two different roles legitimately own the same action — e.g. the
 * Shopify Data Import page is granted under the `shopify` module while the
 * routes historically demanded `system:edit`, which locked every Shopify-only
 * role out of its own page.
 */
export function requireAnyGrant(checks: readonly { module: string; action: PermissionAction }[]) {
  return guardWith((perms) => checks.some((check) => Boolean(perms.effective[check.module]?.[check.action])))
}

/** True when the caller holds `action` on the module; denies on any doubt. */
export async function callerCan(req: Request, moduleKey: string, action: PermissionAction): Promise<boolean> {
  const userId = req.userId
  if (!userId || !db) return false
  try {
    const perms = await computeUserPermissions(userId)
    return Boolean(perms?.effective[moduleKey]?.[action])
  } catch (err) {
    logger.error({ err: { message: err instanceof Error ? err.message : String(err) } }, 'RBAC permission check failed')
    return false
  }
}

/** Same check as requirePermission, narrowed to one page of the module. */
export function requirePagePermission(moduleKey: string, pagePath: string, action: PermissionAction) {
  return permissionGuard(moduleKey, action, pagePath)
}

export const RESOURCE_MODULE: Record<string, string> = {
  products: 'inventory',
  customers: 'sales',
  suppliers: 'purchase',
  'sales-orders': 'sales',
  invoices: 'sales',
  'sales-invoice-items': 'sales',
  'purchase-orders': 'purchase',
  'purchase-invoices': 'purchase',
  'sales-returns': 'sales',
  'purchase-returns': 'purchase',
  // The Supplier Dues API belongs to the /reports/supplier-dues PAGE (the
  // reports module owns that path — see SECTION_PATHS.reports). Its route
  // decorators keep the purchase-module gate as well, so both halves of the
  // UI (page entry + Pay button) are enforced.
  'supplier-dues': 'reports',
  inventory: 'inventory',
  'bank-accounts': 'accounts',
  ledger: 'accounts',
  expenses: 'accounts',
  payments: 'accounts',
  users: 'system',
  'audit-logs': 'system',
  'activity-logs': 'system',
  'sync-logs': 'shopify',
  'silver-rates': 'silver-rate',
  settings: 'system',
  'print-templates': 'system',
  stats: 'dashboard',
  search: 'dashboard',
  dashboard: 'dashboard',
  reports: 'reports',
}

/**
 * Resources whose API surface belongs to exactly one page. Shared resources
 * (products, customers, stats, search, settings…) stay module-level so denying
 * a page's Edit cannot break another page that writes through the same table.
 *
 * Every value must be a page listed in SECTION_PATHS for the resource's module
 * above — the invariant `rbac.test.ts` pins — otherwise no saved section row
 * could ever match it and the mapping would silently degrade to module-level.
 */
export const RESOURCE_PAGE: Record<string, string> = {
  expenses: '/accounts/expenses',
  payments: '/accounts/payments',
  'bank-accounts': '/accounts/bank',
  ledger: '/accounts/ledger',
  'purchase-orders': '/purchase/orders',
  // Reading the bill list is the /purchase/invoices page's action — the same
  // path PurchaseInvoices.tsx and the route-level guard use.
  'purchase-invoices': '/purchase/invoices',
  'purchase-returns': '/purchase/return',
  'sales-orders': '/sales/orders',
  // SupplierDues.tsx gates its Pay button by this page path.
  'supplier-dues': '/reports/supplier-dues',
  // Supplier CRUD is owned by the Suppliers list page (Suppliers.tsx gates its
  // row Delete by /suppliers/list).
  suppliers: '/suppliers/list',
  'audit-logs': '/system/audit',
  'activity-logs': '/system/activity',
  // print-templates is deliberately absent: invoices of every module print
  // through it, so it must not depend on the Print Designer page.
}

/**
 * Resources whose WRITE endpoints are edits of existing rows rather than
 * creates: recording or sweeping supplier dues changes money that is already
 * on the books, exactly as its route decorators declare (`edit`, not
 * `create`). Without this, enforceRbac would demand `create` on a POST whose
 * UI only checks `edit`.
 */
const WRITE_IS_EDIT = new Set(['supplier-dues'])

/** HTTP method → permission action for `enforceRbac`. */
export function permissionActionFor(method: string, resource: string): PermissionAction {
  const m = method.toLowerCase()
  if (m === 'get') return 'view'
  if (m === 'delete') return 'delete'
  if (WRITE_IS_EDIT.has(resource)) return 'edit'
  return m === 'post' ? 'create' : 'edit'
}

export function enforceRbac(req: Request, res: Response, next: NextFunction) {
  const userId = req.userId
  if (!userId) {
    res.status(401).json({ error: 'Not authenticated' })
    return
  }
  if (!db) {
    res.status(503).json({ error: 'Database unavailable, cannot verify permissions' })
    return
  }

  const segments = req.path.split('/').filter(Boolean)
  const first = segments[0] ?? ''
  const moduleKey = RESOURCE_MODULE[first]
  if (!moduleKey) return next()

  const action = permissionActionFor(req.method, first)

  computeUserPermissions(userId)
    .then((perms) => {
      if (!perms) {
        res.status(401).json({ error: 'User not found' })
        return
      }
      const pagePath = RESOURCE_PAGE[first]
      // The supplier list is also read by the Products form's vendor picker,
      // so a Products/Inventory viewer may read the list without Purchase access.
      const supplierListForProducts =
        first === 'suppliers' && segments.length === 1 && action === 'view'
      const granted =
        (pagePath
          ? sectionAllows(perms.effective, moduleKey, pagePath, action)
          : Boolean(perms.effective[moduleKey]?.[action])) ||
        (supplierListForProducts &&
          Boolean(perms.effective.products?.view || perms.effective.inventory?.view))
      if (!granted) {
        res.status(403).json({ error: 'Access denied' })
        return
      }
      next()
    })
    .catch((err) => {
      logger.error({ err: { message: err.message } }, 'RBAC permission check failed')
      // Storage failure, not a permission decision: 503 tells the client to
      // retry instead of treating the user as unauthorized.
      res.status(503).json({ error: 'Database unavailable, cannot verify permissions' })
    })
}
