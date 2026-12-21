import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { AutoSyncScheduleCopy } from './SyncCompare'

// The "Every Every 10 minutes" regression.
//
// `intervalLabel` comes from the backend's formatAutoSyncInterval, which
// already renders the prefix ("Every 10 minutes", "Every 1 hour", "Disabled").
// The page prepended its own "Every " once, so an enabled schedule read
// "Every Every 10 minutes, the sync runs both ways."

const read = (relative: string) => readFileSync(new URL(relative, import.meta.url), 'utf8')

/** Strip tags so JSX text nodes read as one continuous string. */
function text(html: string): string {
  return html.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim()
}

test('an enabled schedule renders "Every 10 minutes, the sync runs both ways." — never "Every Every"', () => {
  const raw = renderToStaticMarkup(<AutoSyncScheduleCopy enabled intervalLabel="Every 10 minutes" />)
  const plain = text(raw)
  assert.match(
    plain,
    /^Every 10 minutes, the sync runs both ways\./,
    'the label supplies its own "Every ", so the sentence starts with it',
  )
  assert.doesNotMatch(plain, /Every Every/, 'the duplicate prefix is gone')
  assert.ok(raw.includes('<strong>Every 10 minutes</strong>'), 'the label itself is still emphasised')
})

test('every enabled label keeps exactly one "Every"', () => {
  for (const label of ['Every 10 minutes', 'Every 1 hour', 'Every 2 minutes']) {
    const plain = text(renderToStaticMarkup(<AutoSyncScheduleCopy enabled intervalLabel={label} />))
    const occurrences = plain.match(/Every/g)?.length ?? 0
    assert.equal(occurrences, 1, `"${label}" should appear once as a prefix, got: ${plain.slice(0, 60)}`)
    assert.ok(plain.startsWith(label), `the sentence opens with the label: ${plain.slice(0, 60)}`)
  }
})

test('a disabled schedule still explains what Full Sync Now does', () => {
  const plain = text(renderToStaticMarkup(<AutoSyncScheduleCopy enabled={false} intervalLabel="Disabled" />))
  assert.match(plain, /Auto-sync is off \(Disabled\)/)
  assert.doesNotMatch(plain, /Every Every/)
  assert.match(plain, /Full Sync Now/)
})

test('the page itself never prepends "Every " to the label', () => {
  const source = read('./SyncCompare.tsx')
  assert.ok(
    !source.includes('Every <strong>{auto.intervalLabel}</strong>'),
    'the literal "Every " prefix was the bug',
  )
  assert.ok(
    source.includes('<AutoSyncScheduleCopy enabled={auto.enabled} intervalLabel={auto.intervalLabel} />'),
    'the copy lives in the tested component',
  )
})
