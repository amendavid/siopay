'use server'

import * as Sentry from '@sentry/nextjs'
import { safeError } from '@/lib/observability/safe-error'
import { redirect } from 'next/navigation'
import type { IdentityFormState } from '@/components/test-checkout/IdentityForm'
import {
  isTestCheckoutEnabled,
  parseContact,
  parseIdentity,
  startTestCheckoutSession,
  TestCheckoutError,
  updateTestSessionContact,
} from '@/lib/checkout/test-checkout'
import { parseFeexPayKeys, parseGatewayKeys, parsePayDunyaKeys, saveTestFeexPayKeys, saveTestGatewayKeys, saveTestPayDunyaKeys } from '@/lib/checkout/test-gateway-keys'
import { EncryptionKeyError } from '@/lib/crypto/encrypt'
import { timed } from '@/lib/checkout/timing'
import type { GatewayKeysFormState } from '@/components/test-checkout/GatewayKeysForm'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const FIELD_ERRORS = {
  email: 'Adresse e-mail invalide.',
  phone: 'Numéro de téléphone invalide.',
  country: 'Pays invalide.',
} as const

/** End of step 1: validates the identity, creates the is_test session, moves to step 2. */
export async function startTestSession(_state: IdentityFormState, formData: FormData): Promise<IdentityFormState> {
  if (!isTestCheckoutEnabled()) return { error: 'Page de test désactivée.' }

  const link = String(formData.get('link') ?? '')
  if (!UUID.test(link)) return { error: 'Lien de paiement invalide.' }

  const parsed = parseIdentity({
    email: String(formData.get('email') ?? ''),
    phone: String(formData.get('phone') ?? ''),
    country: String(formData.get('country') ?? ''),
  })
  if (!parsed.ok) return { error: FIELD_ERRORS[parsed.field] }

  let sessionId: string
  try {
    sessionId = await timed('step1_identity', () => startTestCheckoutSession(link, parsed.identity))
  } catch (err) {
    if (err instanceof TestCheckoutError) return { error: 'Lien de paiement ou pays inconnu.' }
    Sentry.captureException(safeError(err))
    return { error: 'Impossible de démarrer la session de paiement.' }
  }
  redirect(`/test-checkout?session=${sessionId}`)
}

/**
 * Back to step 1 for the SAME session (decision of 21 Dec): new phone and/or
 * country, then step 2 of that session again. No new session.
 */
export async function updateTestContact(_state: IdentityFormState, formData: FormData): Promise<IdentityFormState> {
  if (!isTestCheckoutEnabled()) return { error: 'Page de test désactivée.' }

  const session = String(formData.get('session') ?? '')
  if (!UUID.test(session)) return { error: 'Session de paiement invalide.' }

  const parsed = parseContact({ phone: String(formData.get('phone') ?? ''), country: String(formData.get('country') ?? '') })
  if (!parsed.ok) return { error: FIELD_ERRORS[parsed.field] }

  try {
    await updateTestSessionContact(session, parsed.contact)
  } catch (err) {
    if (err instanceof TestCheckoutError) return { error: 'Session close ou pays inconnu : impossible de modifier les informations.' }
    Sentry.captureException(safeError(err))
    return { error: 'Impossible de modifier les informations.' }
  }
  redirect(`/test-checkout?session=${session}`)
}

const KEY_FIELD_ERRORS = {
  publicKey: 'Clé publique invalide : elle doit commencer par pk_live_.',
  secretKey: 'Clé secrète invalide : elle doit commencer par sk_live_.',
  sandbox: 'Clés sandbox refusées : SioPay fonctionne uniquement en live.',
} as const

/**
 * Vendor keys form: encrypts and stores the test vendor's FedaPay keys. The
 * answer only ever carries the save time; errors never carry a key.
 */
export async function saveTestKeys(_state: GatewayKeysFormState, formData: FormData): Promise<GatewayKeysFormState> {
  if (!isTestCheckoutEnabled()) return { error: 'Page de test désactivée.', savedAt: null }

  const link = String(formData.get('link') ?? '')
  if (!UUID.test(link)) return { error: 'Lien de paiement invalide.', savedAt: null }

  const parsed = parseGatewayKeys({
    publicKey: String(formData.get('publicKey') ?? ''),
    secretKey: String(formData.get('secretKey') ?? ''),
  })
  if (!parsed.ok) return { error: KEY_FIELD_ERRORS[parsed.field], savedAt: null }
  return saved(() => saveTestGatewayKeys(link, parsed.keys))
}

const FEEXPAY_FIELD_ERRORS = {
  apiKey: 'Clé API invalide : elle doit commencer par fp_ (les clés de test sont refusées).',
  shopId: 'Identifiant de boutique invalide.',
} as const

/** Same form for FeexPay: API key and shop id, same guarantees. */
export async function saveTestFeexPay(_state: GatewayKeysFormState, formData: FormData): Promise<GatewayKeysFormState> {
  if (!isTestCheckoutEnabled()) return { error: 'Page de test désactivée.', savedAt: null }

  const link = String(formData.get('link') ?? '')
  if (!UUID.test(link)) return { error: 'Lien de paiement invalide.', savedAt: null }

  const parsed = parseFeexPayKeys({ apiKey: String(formData.get('apiKey') ?? ''), shopId: String(formData.get('shopId') ?? '') })
  if (!parsed.ok) return { error: FEEXPAY_FIELD_ERRORS[parsed.field], savedAt: null }
  return saved(() => saveTestFeexPayKeys(link, parsed.keys))
}

const PAYDUNYA_FIELD_ERRORS = {
  masterKey: 'Clé principale invalide.',
  privateKey: 'Clé privée invalide : elle doit commencer par live_private_ (les clés de test sont refusées).',
  token: 'Token invalide.',
} as const

/** Same form for PayDunya: its three live keys, same guarantees. */
export async function saveTestPayDunya(_state: GatewayKeysFormState, formData: FormData): Promise<GatewayKeysFormState> {
  if (!isTestCheckoutEnabled()) return { error: 'Page de test désactivée.', savedAt: null }

  const link = String(formData.get('link') ?? '')
  if (!UUID.test(link)) return { error: 'Lien de paiement invalide.', savedAt: null }

  const parsed = parsePayDunyaKeys({
    masterKey: String(formData.get('masterKey') ?? ''),
    privateKey: String(formData.get('privateKey') ?? ''),
    token: String(formData.get('token') ?? ''),
  })
  if (!parsed.ok) return { error: PAYDUNYA_FIELD_ERRORS[parsed.field], savedAt: null }
  return saved(() => saveTestPayDunyaKeys(link, parsed.keys))
}

async function saved(save: () => Promise<{ savedAt: string }>): Promise<GatewayKeysFormState> {
  try {
    const { savedAt } = await save()
    return { error: null, savedAt }
  } catch (err) {
    if (err instanceof TestCheckoutError) return { error: 'Lien de paiement inconnu.', savedAt: null }
    if (err instanceof EncryptionKeyError) return { error: 'ENCRYPTION_KEY absente ou invalide sur ce déploiement.', savedAt: null }
    // Name and code only: never the original error object, whose details could
    // echo the written row.
    const code = typeof err === 'object' && err !== null && 'code' in err ? String(err.code) : null
    Sentry.captureException(new Error(`saveTestKeys failed: ${err instanceof Error ? err.name : 'unknown'}${code ? ` (${code})` : ''}`))
    return { error: 'Impossible d’enregistrer les clés.', savedAt: null }
  }
}
