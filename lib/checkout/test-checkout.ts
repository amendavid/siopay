import { createServerClient } from '@/lib/db/client'
import { resolveCaptureStrategy } from '@/lib/payments/capture-strategy'
import { validateAmount } from '@/lib/payments/validation'
import type { Money } from '@/lib/payments/types'

/**
 * S4 test checkout page (app/test-checkout, removed in S7). Off unless
 * ENABLE_TEST_CHECKOUT=1, and never on the production deployment, whatever
 * the flag says.
 */
export function isTestCheckoutEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.ENABLE_TEST_CHECKOUT === '1' && env.VERCEL_ENV !== 'production'
}

export { FEE_DISCLAIMER } from './fee-disclaimer'

const TEST_SESSION_TTL_MINUTES = 30
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const PHONE_NUMBER = /^\+?[0-9]{6,15}$/
const COUNTRY_CODE = /^[A-Za-z]{2}$/

export interface Identity {
  email: string
  phone: string
  country: string
}

export type ParsedIdentity = { ok: true; identity: Identity } | { ok: false; field: keyof Identity }

/** Step 1 input; the country is checked against `countries` when the session is created. */
export function parseIdentity(raw: { email?: string; phone?: string; country?: string }): ParsedIdentity {
  const email = (raw.email ?? '').trim().toLowerCase()
  const phone = (raw.phone ?? '').trim()
  const country = (raw.country ?? '').trim()
  if (!EMAIL.test(email)) return { ok: false, field: 'email' }
  if (!PHONE_NUMBER.test(phone)) return { ok: false, field: 'phone' }
  if (!COUNTRY_CODE.test(country)) return { ok: false, field: 'country' }
  return { ok: true, identity: { email, phone, country: country.toUpperCase() } }
}

export class TestCheckoutError extends Error {
  name = 'TestCheckoutError'
}

export async function listCountries(): Promise<{ code: string; name: string }[]> {
  const db = createServerClient()
  const { data, error } = await db.from('countries').select('code, name').order('name')
  if (error) throw error
  return data
}

/**
 * End of step 1: the buyer (resolved by e-mail within the space, never by
 * phone) gets a checkout session flagged is_test. An open session of the same
 * buyer on the same link is reused while still valid.
 */
export async function startTestCheckoutSession(paymentLinkId: string, identity: Identity): Promise<string> {
  const db = createServerClient()

  const { data: link, error: linkError } = await db.from('payment_links').select('space_id').eq('id', paymentLinkId).maybeSingle()
  if (linkError) throw linkError
  if (!link) throw new TestCheckoutError('Unknown payment link')

  const { data: country, error: countryError } = await db.from('countries').select('code').eq('code', identity.country).maybeSingle()
  if (countryError) throw countryError
  if (!country) throw new TestCheckoutError('Country not supported')

  const { data: customer, error: customerError } = await db
    .from('customers')
    .upsert({ space_id: link.space_id, email: identity.email, phone: identity.phone }, { onConflict: 'space_id,email' })
    .select('id')
    .single()
  if (customerError) throw customerError

  const { data: open, error: openError } = await db
    .from('checkout_sessions')
    .select('id, expires_at')
    .eq('customer_id', customer.id)
    .eq('payment_link_id', paymentLinkId)
    .eq('status', 'ouverte')
    .maybeSingle()
  if (openError) throw openError
  if (open && new Date(open.expires_at).getTime() > Date.now()) return open.id
  if (open) {
    // Past its deadline: close it, so the new session is the only open one.
    const { error } = await db.from('checkout_sessions').update({ status: 'expiree' }).eq('id', open.id).eq('status', 'ouverte')
    if (error) throw error
  }

  const { data: session, error: sessionError } = await db
    .from('checkout_sessions')
    .insert({
      payment_link_id: paymentLinkId,
      // Overwritten by the 0017 trigger from the link; given for the types.
      space_id: link.space_id,
      customer_id: customer.id,
      expires_at: new Date(Date.now() + TEST_SESSION_TTL_MINUTES * 60_000).toISOString(),
      is_test: true,
      metadata: { country: identity.country },
    })
    .select('id')
    .single()
  if (sessionError) throw sessionError
  return session.id
}

export interface TestCheckoutView {
  status: string
  title: string
  price: Money
  /** Methods currently resolved to direct capture; everything else goes through the widget. */
  directChoices: { paymentMethodId: string; name: string }[]
  phone: { number: string; country: string } | null
}

/** Step 2 data, for a test session only. */
export async function loadTestCheckout(sessionId: string): Promise<TestCheckoutView | null> {
  const db = createServerClient()
  const { data: session, error } = await db
    .from('checkout_sessions')
    .select('status, space_id, customer_id, payment_link_id, metadata, is_test')
    .eq('id', sessionId)
    .maybeSingle()
  if (error) throw error
  if (!session || !session.is_test) return null

  const { data: link, error: linkError } = await db
    .from('payment_links')
    .select('title, base_price_amount, offers!inner(base_price_amount, base_price_currency)')
    .eq('id', session.payment_link_id)
    .single()
  if (linkError) throw linkError
  const amount = validateAmount(Number(link.base_price_amount ?? link.offers.base_price_amount))
  if (amount instanceof Error) throw new TestCheckoutError('The payment link has no valid price')

  const { data: customer, error: customerError } = await db.from('customers').select('phone').eq('id', session.customer_id).single()
  if (customerError) throw customerError
  const country = (session.metadata as { country?: unknown }).country
  const phone = customer.phone && typeof country === 'string' ? { number: customer.phone, country } : null

  const { data: credential, error: credentialError } = await db
    .from('gateway_credentials')
    .select('gateway')
    .eq('space_id', session.space_id)
    .eq('is_default', true)
    .eq('status', 'active')
    .maybeSingle()
  if (credentialError) throw credentialError

  // Only the methods of the country the buyer chose at step 1 (decision of
  // 21 Dec), from our data (payment_methods.country_code) — no country is
  // named here. The widget ("Autre moyen de paiement") is always offered.
  const directChoices: TestCheckoutView['directChoices'] = []
  if (credential && typeof country === 'string') {
    const { data: methods, error: methodsError } = await db
      .from('gateway_methods')
      .select('payment_method_id, payment_methods!inner(name, country_code)')
      .eq('gateway_code', credential.gateway)
      .eq('payment_methods.country_code', country)
    if (methodsError) throw methodsError
    for (const method of methods) {
      const resolved = await resolveCaptureStrategy(credential.gateway, method.payment_method_id, session.space_id)
      if (resolved.strategy === 'direct') directChoices.push({ paymentMethodId: method.payment_method_id, name: method.payment_methods.name })
    }
    directChoices.sort((a, b) => a.name.localeCompare(b.name, 'fr'))
  }

  return {
    status: session.status,
    title: link.title,
    price: { amount, currency: link.offers.base_price_currency },
    directChoices,
    phone,
  }
}
