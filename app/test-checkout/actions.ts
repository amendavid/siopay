'use server'

import * as Sentry from '@sentry/nextjs'
import { redirect } from 'next/navigation'
import type { IdentityFormState } from '@/components/test-checkout/IdentityForm'
import { isTestCheckoutEnabled, parseIdentity, startTestCheckoutSession, TestCheckoutError } from '@/lib/checkout/test-checkout'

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
    sessionId = await startTestCheckoutSession(link, parsed.identity)
  } catch (err) {
    if (err instanceof TestCheckoutError) return { error: 'Lien de paiement ou pays inconnu.' }
    Sentry.captureException(err)
    return { error: 'Impossible de démarrer la session de paiement.' }
  }
  redirect(`/test-checkout?session=${sessionId}`)
}
