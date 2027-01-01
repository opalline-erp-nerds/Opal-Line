import assert from 'node:assert/strict'
import { before, test } from 'node:test'
import 'dotenv/config'

// The master key comes from ENCRYPTION_KEY so crypto() never writes an
// .encryption-key file into the working tree during a test run.
process.env.ENCRYPTION_KEY = '0'.repeat(64)
// Never let a test reach the app database: both modules are imported lazily,
// after this line, exactly like the other scratch-DB-free suites here.
delete process.env.DATABASE_URL

let envConfig: typeof import('./envConfig')
let crypto: typeof import('../lib/crypto')

before(async () => {
  envConfig = await import('./envConfig')
  crypto = await import('../lib/crypto')
})

const PLAIN_DOMAIN = 'opal-line-test.myshopify.com'

test('Store domain is never returned as raw ciphertext', () => {
  const cipher = crypto.encryptSecret(PLAIN_DOMAIN)
  assert.ok(crypto.isEncryptedSecret(cipher), 'the fixture really is ciphertext')

  // The regression: /settings/connections wrote SHOPIFY_STORE_URL encrypted
  // while this route read non-secret keys verbatim, so the plaintext domain
  // input rendered the raw encV1: blob.
  assert.equal(envConfig.displayEnvValue({ secret: false }, cipher), PLAIN_DOMAIN)

  // A value that was always plain still passes straight through.
  assert.equal(envConfig.displayEnvValue({ secret: false }, PLAIN_DOMAIN), PLAIN_DOMAIN)

  // Corrupt / foreign-key ciphertext is emptied, never echoed into the input.
  const corrupt = envConfig.displayEnvValue({ secret: false }, 'encV1:00-not-real-ciphertext')
  assert.ok(!corrupt.includes('encV1'), `raw ciphertext leaked into the field: ${corrupt}`)

  assert.equal(envConfig.displayEnvValue({ secret: false }, ''), '')
})

test('ciphertext submitted for a plain field is stored decrypted, never re-encrypted', () => {
  const cipher = crypto.encryptSecret('https://opal-line.myshopify.com')
  const stored = envConfig.valueForStorage({ secret: false }, cipher)

  assert.equal(stored, 'https://opal-line.myshopify.com', 'the real value is what lands in .env')
  assert.ok(!crypto.isEncryptedSecret(stored), 'a plain field must never keep ciphertext')
  // Saving it again is still a no-op — nothing is encrypted twice.
  assert.equal(envConfig.valueForStorage({ secret: false }, stored), stored)
})

test('a secret is encrypted once and masked for display', () => {
  const stored = envConfig.valueForStorage({ secret: true }, 'shpat_supersecretvalue')
  assert.ok(crypto.isEncryptedSecret(stored), 'a fresh secret is encrypted')

  // Re-submitting the stored ciphertext must not encrypt it a second time.
  assert.equal(envConfig.valueForStorage({ secret: true }, stored), stored)

  const shown = envConfig.displayEnvValue({ secret: true }, stored)
  assert.ok(shown.startsWith('••••'), `secrets are masked, got "${shown}"`)
  assert.ok(!shown.includes('supersecret'), 'the raw secret never reaches the UI')
  // An empty secret stays empty rather than becoming a mask of nothing.
  assert.equal(envConfig.displayEnvValue({ secret: true }, ''), '')
})

test('Store domain stays a plain, uniquely-keyed field in ENV_CONFIG_DEFS', () => {
  const def = envConfig.ENV_CONFIG_DEFS.find((d) => d.key === 'SHOPIFY_STORE_URL')
  assert.ok(def, 'SHOPIFY_STORE_URL is still manageable from the UI')
  assert.equal(def.label, 'Store domain')
  assert.equal(def.secret, undefined, 'a domain is not a secret — it must render as plain text')

  const keys = envConfig.ENV_CONFIG_DEFS.map((d) => d.key)
  assert.equal(new Set(keys).size, keys.length, 'no env key is defined twice')
})
