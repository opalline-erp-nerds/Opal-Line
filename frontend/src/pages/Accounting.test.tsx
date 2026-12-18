import test from 'node:test'
import assert from 'node:assert/strict'
import { renderToStaticMarkup } from 'react-dom/server'
import { MemoryRouter } from 'react-router-dom'
import AccountingPage, { ShopifyReconcilePanel, type ShopifyReconcileBreakdown } from './Accounting'
import { AuthContext, type AuthContextValue } from '@/auth/auth-context'

// The Shopify reconcile breakdown must show what the endpoint actually found
// (refunds netted, payments checked, the tolerance), and the reconcile actions
// are `accounts:edit` on the server — the buttons must not exist for a
// read-only role (they could only answer 403).

const result: ShopifyReconcileBreakdown = {
  totalShopifyOrders: 42,
  matched: 38,
  missingInvoice: 2,
  mismatched: 2,
  ordersWithRefunds: 3,
  refundedAmount: 4150,
  missingJournal: 1,
  unmatchedRefunds: 1,
  paymentsChecked: 40,
  missingPaymentJournal: 2,
  tolerance: 0.01,
}

test('the reconcile panel renders every part of the breakdown', () => {
  const html = renderToStaticMarkup(<ShopifyReconcilePanel result={result} />)
  assert.match(html, /Orders: <strong[^>]*>42</, 'total orders')
  assert.match(html, /Matched: <strong[^>]*>38</)
  assert.match(html, /Mismatched: <strong[^>]*>2</)
  assert.match(html, /Missing invoices: <strong[^>]*>2</)
  assert.match(html, /Missing journals: <strong[^>]*>1</)
  assert.match(html, /Orders with refunds: <strong[^>]*>3</, 'orders with refunds are shown, not just counted in a message')
  assert.match(html, /Refunded \(net\): <strong[^>]*>[^<]*4,150/, 'the netted refund total in shop currency')
  assert.match(html, /Unmatched refunds: <strong[^>]*>1</)
  assert.match(html, /Payments checked: <strong[^>]*>40</, 'the payments table is part of the run')
  assert.match(html, /Payments without journal: <strong>2</, 'missing payment journals are surfaced')
  assert.match(html, /0\.01/, 'the tolerance is stated')
  assert.match(html, /differ from their invoice total/, 'the mismatch warning is shown')
})

test('a clean run renders the breakdown without alarm copy', () => {
  const html = renderToStaticMarkup(
    <ShopifyReconcilePanel
      result={{ totalShopifyOrders: 5, matched: 5, missingInvoice: 0, mismatched: 0, ordersWithRefunds: 0, refundedAmount: 0, missingJournal: 0, unmatchedRefunds: 0, paymentsChecked: 5, missingPaymentJournal: 0, tolerance: 0.01 }}
    />,
  )
  assert.match(html, /Matched: <strong[^>]*>5</)
  assert.doesNotMatch(html, /differ from their invoice total/, 'no warning when nothing differs')
  assert.doesNotMatch(html, /Payments without journal/)
})

function fakeAuth(grant: { edit?: boolean } = {}): AuthContextValue {
  return {
    currentUser: null,
    permissions: {},
    permissionsMeta: null,
    users: [],
    loading: false,
    sessionUnavailable: false,
    login: async () => {},
    logout: () => {},
    hasPermission: () => true,
    hasPagePermission: (_path, action) => (action === 'view' ? true : Boolean(grant.edit)),
    refresh: async () => {},
  }
}

function renderPage(grant: { edit?: boolean } = {}): string {
  return renderToStaticMarkup(
    <MemoryRouter>
      <AuthContext.Provider value={fakeAuth(grant)}>
        <AccountingPage />
      </AuthContext.Provider>
    </MemoryRouter>,
  )
}

test('a read-only role never sees the reconcile action buttons', () => {
  const html = renderPage()
  assert.doesNotMatch(html, />Reconcile Shopify</, 'accounts:edit is required by the API')
  assert.doesNotMatch(html, />Repair Journals</)
  assert.match(html, /Reconciliation needs the Accounts module/, 'and the reason is explained')
})

test('an accounts:edit role sees both actions', () => {
  const html = renderPage({ edit: true })
  assert.match(html, />Reconcile Shopify</)
  assert.match(html, />Repair Journals</)
  assert.doesNotMatch(html, /Reconciliation needs the Accounts module/)
})
