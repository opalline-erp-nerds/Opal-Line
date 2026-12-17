// Importing rbac.ts transitively imports db/client.ts, which opens a PostgreSQL
// LISTEN connection at import time. That handle keeps this file's test process
// alive after the tests finish, so the backend test script runs with
// --test-force-exit. Do not call client.end() here instead: tearing the listen
// channel down raises an unhandled CONNECTION_DESTROYED rejection that the
// runner reports as a failed file even when every test passed.
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { MODULE_KEYS, RESOURCE_MODULE, RESOURCE_PAGE, SECTION_PATHS, defaultRolePermissions, emptyPermissions, mergePermissions, permissionActionFor, sanitizePermissions, sectionAllows } from './rbac'

describe('defaultRolePermissions', () => {
  test('no role except Super Admin ships with any module access', () => {
    // Module access is superadmin-controlled: every non-Super-Admin role —
    // Admin included — must default to zero modules, so a new user only ever
    // sees what a super admin has explicitly turned on for them.
    for (const name of ['Admin', 'Manager', 'Accounts', 'Purchase', 'Sales', 'Shopify Manager', 'Customer Support']) {
      assert.deepEqual(defaultRolePermissions(name), emptyPermissions(), name)
    }
  })

  test('the bootstrap owner (Super Admin) has full access everywhere', () => {
    // The install owner is created with this role and is the account that
    // turns modules on for everyone else, so it must keep full access.
    const perms = defaultRolePermissions('Super Admin')
    for (const key of MODULE_KEYS) {
      assert.equal(perms[key].view, true, `${key}.view`)
      assert.equal(perms[key].create, true, `${key}.create`)
      assert.equal(perms[key].edit, true, `${key}.edit`)
      assert.equal(perms[key].delete, true, `${key}.delete`)
    }
  })

  test('an unknown role gets no permissions rather than a crash', () => {
    const perms = defaultRolePermissions('Does Not Exist')
    assert.deepEqual(perms, emptyPermissions())
  })
})

describe('mergePermissions', () => {
  test('a null override inherits the role defaults', () => {
    const role = defaultRolePermissions('Manager')
    const merged = mergePermissions(role, null)
    assert.deepEqual(merged, role)
  })

  test('an override only replaces the actions it names', () => {
    const role = defaultRolePermissions('Manager')
    const merged = mergePermissions(role, { system: { view: true, create: false, edit: false, delete: false } })
    // Manager has no system access by default, so the override grants exactly view.
    assert.equal(merged.system.view, true)
    assert.equal(merged.system.create, false)
    assert.equal(merged.system.edit, false)
    assert.equal(merged.system.delete, false)
    // Untouched modules keep the role's permissions.
    assert.deepEqual(merged.sales, role.sales)
  })

  test('a role default is never widened by an explicit false override', () => {
    // Use a full-access role so the false override is actually narrowing it —
    // every other role is empty by default and would make this vacuous.
    const role = defaultRolePermissions('Super Admin')
    const merged = mergePermissions(role, { system: { view: true, create: true, edit: true, delete: false } })
    assert.equal(merged.system.delete, false)
    assert.equal(role.system.delete, true)
  })

  test('pages follow the module until a saved page list says otherwise', () => {
    const role = defaultRolePermissions('Super Admin')
    const merged = mergePermissions(role, null)
    assert.equal(merged.purchase.sections, undefined)
    const narrowed = mergePermissions(role, {
      purchase: {
        view: true,
        create: true,
        edit: true,
        delete: true,
        sections: {
          '/purchase/report': { view: false, create: false, edit: false, delete: false },
        },
      },
    })
    assert.equal(narrowed.purchase.sections?.['/purchase/report']?.view, false)
    assert.equal(narrowed.purchase.view, true)
  })
})

describe('sanitizePermissions', () => {
  test('keeps known pages and drops anything else', () => {
    const clean = sanitizePermissions({
      purchase: {
        view: true,
        create: false,
        edit: false,
        delete: false,
        sections: {
          '/purchase/entry': { view: true, create: true, edit: false, delete: false },
          '/not-a-page': { view: true, create: true, edit: true, delete: true },
        },
      },
      extra: { view: true, create: true, edit: true, delete: true },
    })
    assert.equal(clean.purchase.view, true)
    assert.equal(clean.purchase.sections?.['/purchase/entry']?.create, true)
    assert.equal(clean.purchase.sections?.['/not-a-page'], undefined)
    assert.equal(clean.extra, undefined)
    assert.equal(Object.keys(SECTION_PATHS).length, MODULE_KEYS.length)
  })

  test('a role with no page list is stored without a sections key', () => {
    const clean = sanitizePermissions({ sales: { view: true, create: false, edit: false, delete: false } })
    assert.equal(clean.sales.sections, undefined)
    assert.equal(clean.sales.view, true)
  })
})

describe('sectionAllows', () => {
  test('a saved page row narrows its module and a missing row follows the module', () => {
    const narrowed = sanitizePermissions({
      purchase: {
        view: true,
        create: true,
        edit: true,
        delete: true,
        sections: { '/purchase/orders': { view: true, create: true, edit: false, delete: true } },
      },
    })
    assert.equal(sectionAllows(narrowed, 'purchase', '/purchase/orders', 'edit'), false)
    assert.equal(sectionAllows(narrowed, 'purchase', '/purchase/orders', 'view'), true)
    // No row for this page: the module grant still applies.
    assert.equal(sectionAllows(narrowed, 'purchase', '/purchase/entry', 'edit'), true)
  })

  test('the module flag is required even when the page row allows the action', () => {
    const perms = sanitizePermissions({
      purchase: {
        view: false,
        create: false,
        edit: false,
        delete: false,
        sections: { '/purchase/orders': { view: true, create: true, edit: true, delete: true } },
      },
    })
    assert.equal(sectionAllows(perms, 'purchase', '/purchase/orders', 'view'), false)
  })
})

describe('RESOURCE_PAGE mappings', () => {
  test('every mapped resource points at a grantable page of its own module', () => {
    // The invariant behind enforceRbac: a page path that is not in the
    // module's SECTION_PATHS can never have a saved section row, so the
    // mapping would silently degrade to a module-level check.
    for (const [resource, page] of Object.entries(RESOURCE_PAGE)) {
      const moduleKey = RESOURCE_MODULE[resource]
      assert.ok(moduleKey, `${resource} has a RESOURCE_MODULE entry`)
      assert.ok(
        SECTION_PATHS[moduleKey]?.includes(page),
        `${resource} → ${page} must be a grantable page of ${moduleKey}`,
      )
    }
  })

  test('purchase invoices, supplier dues and suppliers map to their pages', () => {
    assert.equal(RESOURCE_PAGE['purchase-invoices'], '/purchase/invoices')
    assert.equal(RESOURCE_PAGE['supplier-dues'], '/reports/supplier-dues')
    assert.equal(RESOURCE_PAGE['suppliers'], '/suppliers/list')
    assert.equal(RESOURCE_MODULE['purchase-invoices'], 'purchase')
    assert.equal(RESOURCE_MODULE['suppliers'], 'purchase')
    // SupplierDues.tsx gates its Pay button by /reports/supplier-dues, a page
    // the REPORTS module owns — so the API is enforced through that module and
    // its section row, while the route keeps the purchase-module gate too.
    assert.equal(RESOURCE_MODULE['supplier-dues'], 'reports')
    assert.ok(SECTION_PATHS.reports?.includes('/reports/supplier-dues'))
    assert.ok(SECTION_PATHS.purchase?.includes('/purchase/invoices'))
    assert.ok(SECTION_PATHS.purchase?.includes('/suppliers/list'))
  })

  test('the mapped pages are enforced by sectionAllows the same way the UI reads them', () => {
    const perms = sanitizePermissions({
      purchase: {
        view: true, create: true, edit: true, delete: true,
        sections: { '/purchase/invoices': { view: false, create: false, edit: false, delete: false } },
      },
      reports: {
        view: true, create: true, edit: true, delete: true,
        sections: { '/reports/supplier-dues': { view: true, create: false, edit: false, delete: true } },
      },
    })
    // A role denied the Purchase Invoices page cannot read the bill list API.
    assert.equal(sectionAllows(perms, 'purchase', RESOURCE_PAGE['purchase-invoices']!, 'view'), false)
    assert.equal(sectionAllows(perms, 'purchase', RESOURCE_PAGE['purchase-invoices']!, 'edit'), false)
    // Supplier Dues follows its page row under the reports module — the exact
    // predicate hasPagePermission('/reports/supplier-dues', …) evaluates.
    assert.equal(sectionAllows(perms, 'reports', RESOURCE_PAGE['supplier-dues']!, 'view'), true)
    assert.equal(sectionAllows(perms, 'reports', RESOURCE_PAGE['supplier-dues']!, 'edit'), false)
    // No saved row for the Suppliers list page → the purchase module applies.
    assert.equal(sectionAllows(perms, 'purchase', RESOURCE_PAGE['suppliers']!, 'delete'), true)
  })
})

describe('permissionActionFor', () => {
  test('keeps the generic method mapping and treats supplier-dues writes as edits', () => {
    assert.equal(permissionActionFor('GET', 'purchase-invoices'), 'view')
    assert.equal(permissionActionFor('POST', 'purchase-invoices'), 'create')
    assert.equal(permissionActionFor('PATCH', 'purchase-invoices'), 'edit')
    assert.equal(permissionActionFor('DELETE', 'purchase-invoices'), 'delete')
    assert.equal(permissionActionFor('GET', 'suppliers'), 'view')
    assert.equal(permissionActionFor('POST', 'suppliers'), 'create')
    assert.equal(permissionActionFor('post', 'expenses'), 'create', 'case-insensitive, unchanged for other resources')
    assert.equal(permissionActionFor('delete', 'expenses'), 'delete')
    // Recording or sweeping supplier dues edits money already on the books:
    // the route decorators demand `edit`, so enforceRbac must too — a POST
    // would otherwise demand `create` and lock out every editor.
    assert.equal(permissionActionFor('GET', 'supplier-dues'), 'view')
    assert.equal(permissionActionFor('POST', 'supplier-dues'), 'edit')
    assert.equal(permissionActionFor('PATCH', 'supplier-dues'), 'edit')
    assert.equal(permissionActionFor('DELETE', 'supplier-dues'), 'delete')
  })
})
