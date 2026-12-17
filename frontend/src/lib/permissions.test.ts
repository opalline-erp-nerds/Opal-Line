import test from 'node:test'
import assert from 'node:assert/strict'
import {
  MODULES,
  PAGE_SECTIONS,
  allPermissions,
  applyModuleToggle,
  applyPageToggle,
  emptyPermissions,
  materializePermissions,
  moduleForPath,
  pageAllows,
  pagesForModule,
} from './permissions'

test('every module in the permission grid has the pages from its tab bar', () => {
  assert.equal(pagesForModule('dashboard').map((page) => page.path).join(','), '/,/owner-insights')
  assert.equal(pagesForModule('silver-rate').map((page) => page.path).join(','), '/silver-rate')
  assert.ok(pagesForModule('purchase').some((page) => page.path === '/purchase/entry'))
  assert.ok(pagesForModule('purchase').some((page) => page.path === '/suppliers/ledger'))
  assert.equal(PAGE_SECTIONS.length > 50, true)
})

test('a module switch sets every page, and one page can be turned off on its own', () => {
  const on = applyModuleToggle(emptyPermissions(), 'purchase', 'view')
  assert.equal(on.purchase.view, true)
  assert.equal(on.purchase.sections?.['/purchase/entry']?.view, true)
  assert.equal(on.purchase.sections?.['/purchase/report']?.view, true)
  const reportOff = applyPageToggle(on, 'purchase', '/purchase/report', 'view')
  assert.equal(reportOff.purchase.view, true)
  assert.equal(reportOff.purchase.sections?.['/purchase/report']?.view, false)
  assert.equal(reportOff.purchase.sections?.['/purchase/entry']?.view, true)
})

test('a saved role with no page list still opens every page of a granted module', () => {
  const perms = emptyPermissions()
  perms.purchase = { view: true, create: false, edit: false, delete: false }
  assert.equal(pageAllows(perms, '/purchase/report', 'view'), true)
  assert.equal(pageAllows(perms, '/purchase/entry', 'create'), false)
  const stored = materializePermissions(perms)
  assert.equal(stored.purchase.sections?.['/purchase/report']?.view, true)
  assert.equal(pageAllows(stored, '/purchase/invoices/abc', 'view'), true)
})

test('a saved page row hides that page without hiding the rest of the module', () => {
  const perms = emptyPermissions()
  perms.purchase = {
    view: true,
    create: true,
    edit: true,
    delete: true,
    sections: {
      '/purchase/entry': { view: true, create: true, edit: true, delete: true },
      '/purchase/report': { view: false, create: false, edit: false, delete: false },
    },
  }
  assert.equal(pageAllows(perms, '/purchase/report', 'view'), false)
  assert.equal(pageAllows(perms, '/purchase/entry', 'view'), true)
})

test('Select all and Remove all cover every module and every sub-section', () => {
  const on = allPermissions(true)
  const off = allPermissions(false)
  const actions = ['view', 'create', 'edit', 'delete'] as const
  let rows = 0
  for (const module of MODULES) {
    for (const action of actions) {
      assert.equal(on[module.key][action], true, `${module.key}.${action} on`)
      assert.equal(off[module.key][action], false, `${module.key}.${action} off`)
    }
    for (const page of pagesForModule(module.key)) {
      rows += 1
      for (const action of actions) {
        assert.equal(on[module.key].sections?.[page.path]?.[action], true, `${page.path}.${action} on`)
        assert.equal(off[module.key].sections?.[page.path]?.[action], false, `${page.path}.${action} off`)
      }
    }
  }
  assert.equal(rows, PAGE_SECTIONS.length)
})

test('Supplier Dues and Purchase Invoices page guards resolve through their own modules', () => {
  // SupplierDues.tsx gates its Pay button by hasPagePermission(
  // '/reports/supplier-dues', 'edit'); the backend's route guard must read the
  // SAME row (that path belongs to the reports module), or the button and the
  // API would disagree about who may record a payment.
  assert.equal(moduleForPath('/reports/supplier-dues'), 'reports')
  assert.equal(moduleForPath('/purchase/invoices'), 'purchase')
  assert.equal(moduleForPath('/suppliers/list'), 'purchase')

  const perms = emptyPermissions()
  perms.reports = {
    view: true,
    create: true,
    edit: true,
    delete: true,
    sections: { '/reports/supplier-dues': { view: true, create: false, edit: false, delete: true } },
  }
  perms.purchase = {
    view: true,
    create: true,
    edit: true,
    delete: true,
    sections: { '/purchase/invoices': { view: true, create: true, edit: false, delete: true } },
  }

  // The Pay button shows only with the page's own Edit row…
  assert.equal(pageAllows(perms, '/reports/supplier-dues', 'view'), true)
  assert.equal(pageAllows(perms, '/reports/supplier-dues', 'edit'), false)
  // …and reading the bill list follows its page row too.
  assert.equal(pageAllows(perms, '/purchase/invoices', 'view'), true)
  assert.equal(pageAllows(perms, '/purchase/invoices', 'edit'), false)
  // A denied page hides only itself: the rest of the module still opens.
  const denied = applyPageToggle(perms, 'purchase', '/purchase/invoices', 'view')
  assert.equal(pageAllows(denied, '/purchase/invoices', 'view'), false)
  assert.equal(pageAllows(denied, '/purchase/orders', 'view'), true)
})
