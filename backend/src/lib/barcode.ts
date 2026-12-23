/**
 * Stable product/variant barcode identity.
 *
 * A barcode identifies exactly ONE sellable row (a product or one of its
 * variants). Values are generated on the backend only, from a random seed, in
 * a shape that every Code 128 encoder accepts without switching code sets:
 * the store prefix `OL` followed by 10 Crockford-style characters (no I, L, O
 * or U, so a code read aloud or typed back is hard to mistype).
 *
 * Everything here is pure so the rules can be unit-tested without a database,
 * and so the create/update/variant-generation paths share one definition of
 * "valid".
 */
import { createHash, randomUUID } from 'node:crypto'

export const BARCODE_MIN_LENGTH = 3
export const BARCODE_MAX_LENGTH = 64

/** Prefix for internally generated codes. */
export const BARCODE_PREFIX = 'OL'

// Letters, numbers, dot, dash and underscore. Must start with a letter/number
// so a stray leading separator can never be produced. No whitespace, so a
// keyboard-wedge scan and a typed value normalise to the same string.
const BARCODE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

export function normalizeBarcode(value: unknown): string {
  if (value == null) return ''
  return String(value).trim()
}

export function isValidBarcode(value: unknown): boolean {
  return barcodeFormatError(value) === null && normalizeBarcode(value).length > 0
}

/** Human-readable reason a barcode is not acceptable, or null when it is. */
export function barcodeFormatError(value: unknown): string | null {
  const v = normalizeBarcode(value)
  if (!v) return 'Barcode cannot be empty'
  if (v.length < BARCODE_MIN_LENGTH) return `Barcode must be at least ${BARCODE_MIN_LENGTH} characters`
  if (v.length > BARCODE_MAX_LENGTH) return `Barcode must be at most ${BARCODE_MAX_LENGTH} characters`
  if (!BARCODE_RE.test(v)) return 'Barcode may only contain letters, numbers, dot, dash and underscore'
  return null
}

// Crockford-style alphabet: no I, L, O or U.
const CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'

/**
 * Deterministically derive a barcode candidate from a seed. The same seed
 * always yields the same candidate, which is what makes generation testable
 * and repeatable; callers pass a fresh random seed for each new row.
 */
export function makeBarcode(seed: string): string {
  const digest = createHash('sha256').update(seed).digest()
  let body = ''
  for (let i = 0; i < 10; i++) body += CODE_ALPHABET[digest[i] % CODE_ALPHABET.length]
  return `${BARCODE_PREFIX}${body}`
}

/** A fresh, essentially-unique generation seed. */
export function newBarcodeSeed(): string {
  return randomUUID()
}

/** One fresh candidate barcode. */
export function newBarcode(): string {
  return makeBarcode(newBarcodeSeed())
}

/** True when a value can be carried by Code 128 (printable ASCII). */
export function isCode128Text(value: unknown): boolean {
  const v = normalizeBarcode(value)
  if (!v) return false
  for (const ch of v) {
    const code = ch.codePointAt(0) ?? 0
    if (code < 0x20 || code > 0x7e) return false
  }
  return true
}

export function duplicateBarcodeMessage(barcode: string): string {
  return `Barcode "${barcode}" is already assigned to another product`
}

export function invalidBarcodeMessage(barcode: string): string {
  return `Barcode "${barcode}" is already assigned to another product or variant`
}
