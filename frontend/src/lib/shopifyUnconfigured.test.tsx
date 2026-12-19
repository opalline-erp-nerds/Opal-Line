import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { ShopifyNotConfigured } from '@/components/shopify/sync-cards'

// The unconfigured contract for the pages e2e/ui.spec.ts walks
// ('/', '/shopify/dashboard', '/shopify/compare', '/shopify/price'):
// the mount-time loaders must consume `configured: false` from a 200 payload
// and render ShopifyNotConfigured — never an error card, never a 503 retry.
// The unconfigured e2e run proves this end-to-end; these pins keep the wiring
// from regressing (the pages' states only change inside effects, which server
// rendering never runs).

const read = (relative: string) => readFileSync(new URL(relative, import.meta.url), 'utf8')

test('useShopifyResource trusts the payload`s configured flag (and a 503 still means unconfigured)', () => {
  const source = read('./useShopifyResource.ts')
  assert.ok(
    source.includes('setConfigured(result.configured ?? true)'),
    'a 200 { configured: false } flips the page into its unconfigured state',
  )
  assert.ok(
    source.includes('if (err instanceof ApiError && err.status === 503) setConfigured(false)'),
    'a legacy 503 also lands on the unconfigured state instead of a generic error',
  )
  assert.ok(source.includes('else setError(err instanceof Error'), 'other failures still surface as an error')
})

test('SyncCompare consumes the flag and renders the unconfigured card', () => {
  const source = read('../pages/SyncCompare.tsx')
  assert.ok(
    source.includes('setConfigured(res.configured !== false)'),
    'the payload drives the state — configured:false (and ONLY that) means unconfigured',
  )
  assert.ok(
    source.includes('setError(res.ok === false ? res.error ||'),
    'a configured run that failed surfaces its error instead of "Not Connected"',
  )
  assert.ok(
    source.includes('{!configured && <ShopifyNotConfigured />}'),
    'the unconfigured card is rendered before any comparison content',
  )
  assert.ok(
    source.includes('e instanceof ApiError && e.status === 503'),
    'only a legacy 503 counts as unconfigured — a real failure shows the error card instead',
  )
  assert.ok(
    !/setConfigured\(false\)\s*\n\s*setError/.test(source) || source.includes('if (e instanceof ApiError && e.status === 503)'),
    'the catch never claims "not configured" for an arbitrary error',
  )
})

test('ShopifyPrice gates its content on configured and shows the unconfigured card', () => {
  const source = read('../pages/ShopifyPrice.tsx')
  assert.ok(source.includes('<ShopifyNotConfigured />'), 'the card exists on the price page')
  assert.ok(
    source.includes('{configured && !error ? ('),
    'comparison content (and its StatCards) only renders for a configured store',
  )
  assert.ok(source.includes('{error ? <SyncErrorCard message={error} /> : null}'), 'real failures still show the error card')
})

test('the unconfigured card itself renders actionable guidance', () => {
  const html = renderToStaticMarkup(<ShopifyNotConfigured />)
  assert.match(html, /not connected|not configured/i, 'states the problem')
  assert.match(html, /SHOPIFY_STORE_URL|credentials/i, 'says what to fill in')
})
