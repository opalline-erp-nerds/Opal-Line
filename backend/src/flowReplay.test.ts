import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import http, { type Server } from 'node:http'
import { after, before, describe, test } from 'node:test'

// Shopify Flow webhook replay protection (P1-4).
//
// The Flow route claims its delivery id in `rejectReplayedWebhook` BEFORE the
// handler runs. `releaseWebhookId` FORGETS that claim — it exists so a FAILED
// run can be retried — so calling it after a 200 would hand a captured
// delivery an open door for the whole 3-day window. These tests pin both
// halves over real HTTP: a 200 keeps the id deduplicated, a 500 releases it.
//
// DATABASE_URL is blanked BEFORE anything imports db/client, so the dedupe
// falls back to its memory path: no connection, no row, never a real database.
process.env.DATABASE_URL = ''

let rejectReplayedWebhook: (typeof import('./webhooks'))['rejectReplayedWebhook']
let releaseWebhookId: (typeof import('./webhooks'))['releaseWebhookId']
let resetWebhookDedupe: (typeof import('./webhooks'))['resetWebhookDedupe']

before(async () => {
  ;({ rejectReplayedWebhook, releaseWebhookId, resetWebhookDedupe } = await import('./webhooks'))
})

after(() => {
  resetWebhookDedupe()
})

/** node:http with `agent: false`: no keep-alive pool to tear down on Windows. */
function postJson(port: number, path: string, headers: Record<string, string>): Promise<{ status: number; body: any }> {
  const payload = '{}'
  return new Promise((resolve, reject) => {
    const request = http.request(
      {
        host: '127.0.0.1',
        port,
        path,
        method: 'POST',
        agent: false,
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload), ...headers },
      },
      (res) => {
        let raw = ''
        res.on('data', (chunk) => { raw += String(chunk) })
        res.on('end', () => {
          let body: unknown = null
          try { body = JSON.parse(raw) } catch { body = raw }
          resolve({ status: res.statusCode ?? 0, body })
        })
      },
    )
    request.on('error', reject)
    request.end(payload)
  })
}

async function withFlowApp(
  handler: (req: import('express').Request, res: import('express').Response, next: import('express').NextFunction) => void,
  run: (port: number) => Promise<void>,
): Promise<void> {
  // Imported here (not typed at module scope): express's typings are
  // `export =`, so `typeof import('express').default` does not resolve.
  const express = (await import('express')).default
  const app = express()
  app.use(express.json())
  app.post('/flow', rejectReplayedWebhook, handler)
  const server: Server = app.listen(0, '127.0.0.1')
  await new Promise<void>((resolve, reject) => {
    server.once('listening', () => resolve())
    server.once('error', reject)
  })
  try {
    await run(Number((server.address() as AddressInfo).port))
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
}

describe('Flow webhook delivery-id release', () => {
  test('a 200 keeps the claim: the same X-Shopify-Webhook-Id is a replay', async () => {
    resetWebhookDedupe()
    let handled = 0
    // Mirrors the Flow route's SUCCESS path: it answers 200 and does NOT call
    // releaseWebhookId (releasing would forget the id and reopen the window).
    await withFlowApp(
      (_req, res) => {
        handled++
        res.json({ ok: true })
      },
      async (port) => {
        const id = 'flow-replay-success-1'
        const first = await postJson(port, '/flow', { 'x-shopify-webhook-id': id })
        assert.equal(first.status, 200)
        assert.deepEqual(first.body, { ok: true }, 'the first delivery runs')
        assert.equal(handled, 1)

        const second = await postJson(port, '/flow', { 'x-shopify-webhook-id': id })
        assert.equal(second.status, 200, 'a replay is still a 200 (Shopify treats non-2xx as failure and retries)')
        assert.deepEqual(second.body, { ok: true, duplicate: true }, 'and is reported as a duplicate')
        assert.equal(handled, 1, 'the handler ran exactly once — the 200 did not reopen the window')

        // A different delivery id is unaffected.
        const other = await postJson(port, '/flow', { 'x-shopify-webhook-id': 'flow-replay-success-2' })
        assert.equal(other.status, 200)
        assert.deepEqual(other.body, { ok: true })
        assert.equal(handled, 2, 'a new id is a first delivery')
      },
    )
  })

  test('a failed run releases its id so Shopify\'s retry is processed', async () => {
    resetWebhookDedupe()
    let handled = 0
    await withFlowApp(
      async (_req, res) => {
        handled++
        // The Flow route's CATCH path: release, then answer 5xx.
        await releaseWebhookId('flow-replay-failed-1')
        res.status(500).json({ ok: false })
      },
      async (port) => {
        const id = 'flow-replay-failed-1'
        const first = await postJson(port, '/flow', { 'x-shopify-webhook-id': id })
        assert.equal(first.status, 500)
        assert.equal(handled, 1)

        // Without the release the retry would be swallowed as a duplicate and
        // the payload would never be applied.
        const retry = await postJson(port, '/flow', { 'x-shopify-webhook-id': id })
        assert.equal(retry.status, 500)
        assert.equal(handled, 2, 'the retry is processed as a first delivery')
      },
    )
  })

  test('index.ts keeps the claim on Flow success and releases only on failure', () => {
    // Source pin for the wiring the HTTP tests cannot reach: index.ts is the
    // assembly file and cannot be imported by a test, so assert the shape of
    // the two paths directly — success must NOT release, failure MUST.
    const source = readFileSync(join(__dirname, 'index.ts'), 'utf8')
    const flowStart = source.indexOf("app.post('/api/v1/shopify/flow-webhook'")
    assert.ok(flowStart > 0, 'the Flow route exists')

    const successAt = source.indexOf('Flow webhook processed', flowStart)
    const failureAt = source.indexOf('Flow webhook failed', flowStart)
    assert.ok(successAt > 0 && failureAt > successAt, 'both paths are present and ordered')

    const successPath = source.slice(successAt, failureAt)
    assert.ok(
      // Comments may MENTION the helper; what matters is that no release is
      // INVOKED on the way to the 200.
      !successPath.includes('await releaseWebhookId('),
      'the success path must keep its delivery id claimed (release would forget it and defeat the 3-day dedupe)',
    )
    assert.ok(successPath.includes('res.json({ ok: true'), 'the success path still answers 200')

    const failurePath = source.slice(failureAt, failureAt + 500)
    assert.ok(
      failurePath.includes('await releaseWebhookId('),
      'a failed run releases its id so Shopify\'s retry is processed',
    )
  })
})
