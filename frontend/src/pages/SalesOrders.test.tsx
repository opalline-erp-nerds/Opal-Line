import test from 'node:test'
import assert from 'node:assert/strict'
import { renderToStaticMarkup } from 'react-dom/server'
import { Customer360Body } from './SalesOrders'
import type { Customer360 } from '@/types'

// The inline Customer 360 card used to collapse every failure into a perpetual
// "Loading…": `data === null` meant both "not fetched yet" and "404/error".
// The body component takes the state explicitly, so each branch is pinned here.

const data: Customer360 = {
  lifetimeValue: 152340.5,
  totalOrders: 12,
  outstanding: 4200,
  orders: [
    { id: 'ord-1', internalId: 'SO-1001', shopifyId: '#1001', date: '2026-12-01', value: 1200 },
    { id: 'ord-2', internalId: null, shopifyId: null, date: null, value: 300 },
  ],
  payments: [
    { id: 'pay-1', invoice: 'INV-1', ref: null, date: '2026-12-02', amount: -500 },
    { id: 'pay-2', invoice: null, ref: null, date: null, amount: 0 },
  ],
} as unknown as Customer360

test('the 404 state reads as "no data yet", never as a perpetual Loading', () => {
  const html = renderToStaticMarkup(<Customer360Body state="missing" data={null} onRetry={() => {}} />)
  assert.match(html, /No 360 data recorded/, 'a 404 is a real answer')
  assert.doesNotMatch(html, /Loading/, 'not stuck on the loading state')
  assert.doesNotMatch(html, /Lifetime value/, 'no fabricated numbers')
})

test('a failed load offers a retry instead of loading forever', () => {
  const html = renderToStaticMarkup(<Customer360Body state="error" data={null} onRetry={() => {}} />)
  assert.match(html, /unavailable right now/)
  assert.match(html, />Retry</, 'the user can retry')
  assert.doesNotMatch(html, /Loading/)
})

test('the ready state renders the stats, orders and payments', () => {
  const html = renderToStaticMarkup(<Customer360Body state="ready" data={data} onRetry={() => {}} />)
  assert.match(html, /Lifetime value/)
  assert.match(html, /52,340\.5/, 'lifetime value rendered in Indian grouping')
  assert.match(html, />12</, 'order count rendered')
  assert.match(html, /Recent orders/)
  assert.match(html, /Recent payments/)
  assert.match(html, /SO-1001/)
  assert.doesNotMatch(html, /Loading/)
})

test('an empty ready state shows the stats without the list sections', () => {
  const html = renderToStaticMarkup(
    <Customer360Body
      state="ready"
      data={{ lifetimeValue: 0, totalOrders: 0, outstanding: 0, orders: [], payments: [] } as unknown as Customer360}
      onRetry={() => {}}
    />,
  )
  assert.match(html, /Lifetime value/)
  assert.doesNotMatch(html, /Recent orders/)
  assert.doesNotMatch(html, /Recent payments/)
})

test('the idle/loading state still says Loading', () => {
  const html = renderToStaticMarkup(<Customer360Body state="loading" data={null} onRetry={() => {}} />)
  assert.match(html, /Loading/)
})
