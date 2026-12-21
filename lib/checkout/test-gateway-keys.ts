import { createServerClient } from '@/lib/db/client'
import { encryptJson, toBytea } from '@/lib/crypto/encrypt'
import { FEDAPAY_SANDBOX_KEY_PREFIXES } from '@/lib/payments/gateways/fedapay/config'
import { TestCheckoutError } from './test-checkout'

/**
 * S4 test page (app/test-checkout, removed in S7): the test vendor's FedaPay
 * keys, entered once on the deployment and stored like any vendor's keys —
 * one block encrypted by lib/crypto/encrypt.ts (ENCRYPTION_KEY of the
 * deployment) in gateway_credentials.credentials_encrypted. The keys are
 * never returned, logged nor shown again: callers only get the save time.
 */

// The test page drives FedaPay only (its widget, its keys).
const TEST_PAGE_GATEWAY = 'fedapay'
const KEY = /^\S{1,200}$/

/** Live keys only: SioPay never builds for a gateway test mode (decision of 21 Dec). */
export interface GatewayKeys {
  publicKey: string
  secretKey: string
}

export type ParsedGatewayKeys = { ok: true; keys: GatewayKeys } | { ok: false; field: keyof GatewayKeys | 'sandbox' }

const isSandboxKey = (key: string) => FEDAPAY_SANDBOX_KEY_PREFIXES.some((prefix) => key.startsWith(prefix))

export function parseGatewayKeys(raw: { publicKey?: string; secretKey?: string }): ParsedGatewayKeys {
  const publicKey = (raw.publicKey ?? '').trim()
  const secretKey = (raw.secretKey ?? '').trim()
  if (!KEY.test(publicKey)) return { ok: false, field: 'publicKey' }
  if (!KEY.test(secretKey)) return { ok: false, field: 'secretKey' }
  if (isSandboxKey(publicKey) || isSandboxKey(secretKey)) return { ok: false, field: 'sandbox' }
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

/** "Saved on …" for the page: the save time of the FedaPay default credential, never its content. */
export async function loadTestGatewayKeysStatus(paymentLinkId: string): Promise<{ savedAt: string } | null> {
  const db = createServerClient()
  const { data: link, error: linkError } = await db.from('payment_links').select('space_id').eq('id', paymentLinkId).maybeSingle()
  if (linkError) throw dbError('payment link lookup', linkError)
  if (!link) return null

  const { data: credential, error } = await db
    .from('gateway_credentials')
    .select('gateway, updated_at')
    .eq('space_id', link.space_id)
    .eq('is_default', true)
    .maybeSingle()
  if (error) throw dbError('credential lookup', error)
  return credential && credential.gateway === TEST_PAGE_GATEWAY ? { savedAt: credential.updated_at } : null
}
