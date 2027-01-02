import { createServerClient } from '@/lib/db/client'
import { decryptJson, encryptJson, fromBytea, toBytea } from '@/lib/crypto/encrypt'
import { FEDAPAY_LIVE_KEY_PREFIXES, FEDAPAY_SANDBOX_KEY_PREFIXES } from '@/lib/payments/gateways/fedapay/config'
import { FEEXPAY_LIVE_KEY_PREFIX } from '@/lib/payments/gateways/feexpay/config'
import { PAYDUNYA_KEY, PAYDUNYA_LIVE_PRIVATE_KEY_PREFIX } from '@/lib/payments/gateways/paydunya/config'
import { TestCheckoutError } from './test-checkout'

/**
 * S4 test page (app/test-checkout, removed in S7): the test vendor's gateway
 * keys (FedaPay, FeexPay or PayDunya), entered once on the deployment and stored like any vendor's keys —
 * one block encrypted by lib/crypto/encrypt.ts (ENCRYPTION_KEY of the
 * deployment) in gateway_credentials.credentials_encrypted. The keys are
 * never returned, logged nor shown again: callers only get the save time and
 * the SHAPE of the public key (prefix, length) to spot a truncated key.
 * The gateway saved last becomes the space's default, i.e. the one the test
 * page pays with; the others' credentials are kept, no longer default.
 */

export type TestGateway = 'fedapay' | 'feexpay' | 'paydunya'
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

export interface FeexPayKeys {
  apiKey: string
  shopId: string
}

const SHOP_ID = /^[A-Za-z0-9_-]{1,100}$/

/** Live key only (fp_): a test key (test_…) is refused, like any other value. */
export function parseFeexPayKeys(raw: { apiKey?: string; shopId?: string }): { ok: true; keys: FeexPayKeys } | { ok: false; field: keyof FeexPayKeys } {
  const apiKey = cleaned(raw.apiKey)
  const shopId = cleaned(raw.shopId)
  if (!isLiveKey(apiKey, FEEXPAY_LIVE_KEY_PREFIX)) return { ok: false, field: 'apiKey' }
  if (!SHOP_ID.test(shopId)) return { ok: false, field: 'shopId' }
  return { ok: true, keys: { apiKey, shopId } }
}

export interface PayDunyaKeys {
  masterKey: string
  privateKey: string
  token: string
}

/** Live private key only (live_private_): the sandbox one (test_private_…) is refused. */
export function parsePayDunyaKeys(raw: { masterKey?: string; privateKey?: string; token?: string }): { ok: true; keys: PayDunyaKeys } | { ok: false; field: keyof PayDunyaKeys } {
  const masterKey = cleaned(raw.masterKey)
  const privateKey = cleaned(raw.privateKey)
  const token = cleaned(raw.token)
  if (!PAYDUNYA_KEY.test(masterKey)) return { ok: false, field: 'masterKey' }
  if (!isLiveKey(privateKey, PAYDUNYA_LIVE_PRIVATE_KEY_PREFIX)) return { ok: false, field: 'privateKey' }
  if (!PAYDUNYA_KEY.test(token)) return { ok: false, field: 'token' }
  return { ok: true, keys: { masterKey, privateKey, token } }
}

/** A database error without its details (which could echo the written row). */
function dbError(step: string, error: { code?: string }): Error {
  return new Error(`saveTestGatewayKeys: ${step} failed${error.code ? ` (${error.code})` : ''}`)
}

export function saveTestGatewayKeys(paymentLinkId: string, keys: GatewayKeys): Promise<{ savedAt: string }> {
  return saveDefaultCredential(paymentLinkId, 'fedapay', { secret_key: keys.secretKey, public_key: keys.publicKey })
}

export function saveTestFeexPayKeys(paymentLinkId: string, keys: FeexPayKeys): Promise<{ savedAt: string }> {
  return saveDefaultCredential(paymentLinkId, 'feexpay', { api_key: keys.apiKey, shop_id: keys.shopId })
}

export function saveTestPayDunyaKeys(paymentLinkId: string, keys: PayDunyaKeys): Promise<{ savedAt: string }> {
  return saveDefaultCredential(paymentLinkId, 'paydunya', { master_key: keys.masterKey, private_key: keys.privateKey, token: keys.token })
}

/**
 * Saves the keys as the default credential of the space owning the payment
 * link: updates this gateway's credential of the space, or creates it.
 */
async function saveDefaultCredential(paymentLinkId: string, gateway: TestGateway, credentials: Record<string, string>): Promise<{ savedAt: string }> {
  const db = createServerClient()

  const { data: link, error: linkError } = await db
    .from('payment_links')
    .select('space_id, offers!inner(base_price_currency)')
    .eq('id', paymentLinkId)
    .maybeSingle()
  if (linkError) throw dbError('payment link lookup', linkError)
  if (!link) throw new TestCheckoutError('Unknown payment link')

  const credentialsEncrypted = toBytea(await encryptJson(credentials))

  const { data: current, error: currentError } = await db
    .from('gateway_credentials')
    .select('id')
    .eq('space_id', link.space_id)
    .eq('gateway', gateway)
    .order('created_at')
    .limit(1)
    .maybeSingle()
  if (currentError) throw dbError('credential lookup', currentError)

  // At most one default per space (0011): the other gateways step down first.
  const { error: demoteError } = await db
    .from('gateway_credentials')
    .update({ is_default: false })
    .eq('space_id', link.space_id)
    .eq('is_default', true)
    .neq('gateway', gateway)
  if (demoteError) throw dbError('previous default update', demoteError)

  if (current) {
    const { data, error } = await db
      .from('gateway_credentials')
      .update({ credentials_encrypted: credentialsEncrypted, status: 'active', is_default: true })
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
      gateway,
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
  /** The gateway the test page currently pays with. */
  gateway: TestGateway
  savedAt: string
  /** FedaPay: prefix and length of the stored public key; null for the others (no public key), or when this deployment cannot decrypt it. Never the key. */
  publicKey: { prefix: string; length: number } | null
  /** PayDunya only: every stored key has the expected characters; null when this deployment cannot decrypt them. Never a key. */
  wellFormed?: boolean | null
}

/** The public key's documented prefix (or its first characters) and its length. */
function shapeOf(key: string): { prefix: string; length: number } {
  const prefix = key.startsWith(FEDAPAY_LIVE_KEY_PREFIXES.publicKey) ? FEDAPAY_LIVE_KEY_PREFIXES.publicKey : key.slice(0, 3)
  return { prefix, length: key.length }
}

async function payDunyaKeysWellFormed(encrypted: string): Promise<boolean | null> {
  try {
    const stored = await decryptJson<Record<string, unknown>>(fromBytea(encrypted))
    const keys = [stored.master_key, stored.private_key, stored.token]
    return keys.every((key) => typeof key === 'string' && PAYDUNYA_KEY.test(key)) && String(stored.private_key).startsWith(PAYDUNYA_LIVE_PRIVATE_KEY_PREFIX)
  } catch {
    return null
  }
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
  if (!credential) return null
  if (credential.gateway === 'feexpay') return { gateway: 'feexpay', savedAt: credential.updated_at, publicKey: null }
  if (credential.gateway === 'paydunya') {
    return { gateway: 'paydunya', savedAt: credential.updated_at, publicKey: null, wellFormed: await payDunyaKeysWellFormed(credential.credentials_encrypted) }
  }
  if (credential.gateway !== 'fedapay') return null

  let publicKey: TestGatewayKeysStatus['publicKey'] = null
  try {
    const stored = await decryptJson<{ public_key?: unknown }>(fromBytea(credential.credentials_encrypted))
    if (typeof stored.public_key === 'string') publicKey = shapeOf(stored.public_key)
  } catch {
    // Saved with another ENCRYPTION_KEY: said as such on the page.
  }
  return { gateway: 'fedapay', savedAt: credential.updated_at, publicKey }
}
