import { createHmac, hkdfSync } from 'node:crypto'

/** HKDF label of this one use. Changing it changes every fingerprint. */
const SUBKEY_LABEL = 'siopay/log-reference-fingerprint/v1'

/**
 * Keyed fingerprint of a value we must not repeat (decision of 29 Dec): the
 * same value always gives the same fingerprint, so repeated webhooks can still
 * be matched. A plain hash would not do: an 8-digit phone number is found
 * again by trying them all. The key is a subkey derived from ENCRYPTION_KEY by
 * HKDF for this use alone (decision of 30 Dec): the encryption key itself never
 * computes a fingerprint. Without a key, nothing at all is said about the value.
 */
export function referenceFingerprint(value: string): string {
  const encryptionKey = Buffer.from(process.env.ENCRYPTION_KEY ?? '', 'base64')
  if (encryptionKey.length === 0) return 'unavailable'
  const subkey = Buffer.from(hkdfSync('sha256', encryptionKey, '', SUBKEY_LABEL, 32))
  return createHmac('sha256', subkey).update(value).digest('hex').slice(0, 16)
}
