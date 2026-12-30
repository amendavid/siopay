import { createHmac } from 'node:crypto'

/**
 * Keyed fingerprint of a value we must not repeat (decision of 29 Dec): the
 * same value always gives the same fingerprint, so repeated webhooks can still
 * be matched. A plain hash would not do: an 8-digit phone number is found
 * again by trying them all. Derived from ENCRYPTION_KEY, with its own prefix;
 * without a key, nothing at all is said about the value.
 */
export function referenceFingerprint(value: string): string {
  const key = process.env.ENCRYPTION_KEY
  if (!key) return 'unavailable'
  return createHmac('sha256', key).update(`webhook-reference:${value}`).digest('hex').slice(0, 16)
}
