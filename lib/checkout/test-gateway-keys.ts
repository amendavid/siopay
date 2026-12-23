import { createServerClient } from '@/lib/db/client'
import { decryptJson, encryptJson, fromBytea, toBytea } from '@/lib/crypto/encrypt'
import { FEDAPAY_LIVE_KEY_PREFIXES, FEDAPAY_SANDBOX_KEY_PREFIXES } from '@/lib/payments/gateways/fedapay/config'
import { TestCheckoutError } from './test-checkout'

/**
 * S4 test page (app/test-checkout, removed in S7): the test vendor's FedaPay
 * keys, entered once on the deployment and stored like any vendor's keys —
 * one block encrypted by lib/crypto/encrypt.ts (ENCRYPTION_KEY of the
 * deployment) in gateway_credentials.credentials_encrypted. The keys are
 * never returned, logged nor shown again: callers only get the save time and
 * the SHAPE of the public key (prefix, length) to spot a truncated key.
 */

// The test page drives FedaPay only (its widget, its keys).
const TEST_PAGE_GATEWAY = 'fedapay'
const MAX_KEY_LENGTH = 200
const WHITESPACE = /\s+/g

/** Live keys only: SioPay never builds for a gateway test mode (decision of 21 Dec). */
export interface GatewayKeys {
  publicKey: string
  secretKey: string
}

export type ParsedGatewayKeys = { ok: true; keys: GatewayKeys } | { ok: false; field: keyof GatewayKeys | 'sandbox' }

const isSandboxKey = (key: string) => FEDAPAY_SANDBOX_KEY_PREFIXES.some((prefix) => key.startsWith(prefix))

/** A key as pasted, every whitespace removed (copy-paste adds spaces and line breaks). */
const cleaned = (key: string | undefined) => (key ?? '').replace(WHITESPACE, '')
const isLiveKey = (key: string, prefix: string) => key.startsWith(prefix) && key.length > prefix.length && key.length <= MAX_KEY_LENGTH

export function parseGatewayKeys(raw: { publicKey?: string; secretKey?: string }): ParsedGatewayKeys {
  const publicKey = cleaned(raw.publicKey)
  const secretKey = cleaned(raw.secretKey)
  if (isSandboxKey(publicKey) || isSandboxKey(secretKey)) return { ok: false, field: 'sandbox' }
  if (!isLiveKey(publicKey, FEDAPAY_LIVE_KEY_PREFIXES.publicKey)) return { ok: false, field: 'publicKey' }
  if (!isLiveKey(secretKey, FEDAPAY_LIVE_KEY_PREFIXES.secretKey)) return { ok: false, field: 'secretKey' }
  return { ok: true, keys: { publicKey, secretKey } }
}

/** A database error without its details (which could echo the written row). */
function dbError(step: string, error: { code?: string }): Error {
  return new Error(`saveTestGatewayKeys: ${step} failed${error.code ? ` (${error.code})` : ''}`)
}

/**
 * Saves the keys as the default credential of the space owning the payment
 * link: updates the existing FedaPay default credential, or creates it.
 */
export async function saveTestGatewayKeys(paymentLinkId: string, keys: GatewayKeys): Promise<{ savedAt: string }> {
  const db = createServerClient()

  const { data: link, error: linkError } = await db
    .from('payment_links')
    .select('space_id, offers!inner(base_price_currency)')
    .eq('id', paymentLinkId)
    .maybeSingle()
  if (linkError) throw dbError('payment link lookup', linkError)
  if (!link) throw new TestCheckoutError('Unknown payment link')

  const credentialsEncrypted = toBytea(
    await encryptJson({ secret_key: keys.secretKey, public_key: keys.publicKey }),
  )

  const { data: current, error: currentError } = await db
    .from('gateway_credentials')
    .select('id, gateway')
    .eq('space_id', link.space_id)
    .eq('is_default', true)
    .maybeSingle()
  if (currentError) throw dbError('credential lookup', currentError)
  if (current && current.gateway !== TEST_PAGE_GATEWAY) throw new TestCheckoutError('The default credential of this space is another gateway')

  if (current) {
    const { data, error } = await db
      .from('gateway_credentials')
      .update({ credentials_encrypted: credentialsEncrypted, status: 'active' })
      .eq('id', current.id)
      .select('updated_at')
      .single()
    if (error) throw dbError('credential update', error)
    return { savedAt: data.updated_at }
  }

  const { data, error } = await db
    .from('gateway_credentials')
    .insert({
      space_id: link.space_id,
      gateway: TEST_PAGE_GATEWAY,
      credentials_encrypted: credentialsEncrypted,
      currency: link.offers.base_price_currency,
      is_default: true,
    })
    .select('updated_at')
    .single()
  if (error) throw dbError('credential insert', error)
  return { savedAt: data.updated_at }
}

export interface TestGatewayKeysStatus {
  savedAt: string
  /** Prefix and length of the stored public key; null when this deployment cannot decrypt it. Never the key. */
  publicKey: { prefix: string; length: number } | null
}

/** The public key's documented prefix (or its first characters) and its length. */
function shapeOf(key: string): { prefix: string; length: number } {
  const prefix = key.startsWith(FEDAPAY_LIVE_KEY_PREFIXES.publicKey) ? FEDAPAY_LIVE_KEY_PREFIXES.publicKey : key.slice(0, 3)
  return { prefix, length: key.length }
}

/** "Saved on …" and the public key's shape, decrypted here with this deployment's ENCRYPTION_KEY. */
export async function loadTestGatewayKeysStatus(paymentLinkId: string): Promise<TestGatewayKeysStatus | null> {
  const db = createServerClient()
  const { data: link, error: linkError } = await db.from('payment_links').select('space_id').eq('id', paymentLinkId).maybeSingle()
  if (linkError) throw dbError('payment link lookup', linkError)
  if (!link) return null

  const { data: credential, error } = await db
    .from('gateway_credentials')
    .select('gateway, updated_at, credentials_encrypted')
    .eq('space_id', link.space_id)
    .eq('is_default', true)
    .maybeSingle()
  if (error) throw dbError('credential lookup', error)
  if (!credential || credential.gateway !== TEST_PAGE_GATEWAY) return null

  let publicKey: TestGatewayKeysStatus['publicKey'] = null
  try {
    const stored = await decryptJson<{ public_key?: unknown }>(fromBytea(credential.credentials_encrypted))
    if (typeof stored.public_key === 'string') publicKey = shapeOf(stored.public_key)
  } catch {
    // Saved with another ENCRYPTION_KEY: said as such on the page.
  }
  return { savedAt: credential.updated_at, publicKey }
}
