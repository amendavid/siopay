import { createServerClient } from '@/lib/db/client'
import { loadGatewayStrategies, loadHostedPageDomain, resolveCaptureStrategies } from '@/lib/payments/capture-strategy'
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
const PHONE_SEPARATORS = /[\s.\-()]/g
const COUNTRY_CODE = /^[A-Za-z]{2}$/

export interface Identity {
  email: string
  phone: string
  country: string
}

export type ParsedIdentity = { ok: true; identity: Identity } | { ok: false; field: keyof Identity }

export type Contact = Pick<Identity, 'phone' | 'country'>
export type ParsedContact = { ok: true; contact: Contact } | { ok: false; field: keyof Contact }

/**
 * Phone and country as typed. Spaces, dots, dashes and brackets are removed
 * (decision of 21 Dec); the full normalization (country rules, 0038) runs on
 * the server before any gateway call.
 */
export function parseContact(raw: { phone?: string; country?: string }): ParsedContact {
  const phone = (raw.phone ?? '').replace(PHONE_SEPARATORS, '')
  const country = (raw.country ?? '').trim()
  if (!PHONE_NUMBER.test(phone)) return { ok: false, field: 'phone' }
  if (!COUNTRY_CODE.test(country)) return { ok: false, field: 'country' }
  return { ok: true, contact: { phone, country: country.toUpperCase() } }
}

/** Step 1 input; the country is checked against `countries` when the session is created. */
export function parseIdentity(raw: { email?: string; phone?: string; country?: string }): ParsedIdentity {
  const email = (raw.email ?? '').trim().toLowerCase()
  if (!EMAIL.test(email)) return { ok: false, field: 'email' }
  const contact = parseContact(raw)
  if (!contact.ok) return contact
  return { ok: true, identity: { email, ...contact.contact } }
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

  // Independent reads, in parallel: one round trip instead of two (21 Dec).
  const [{ data: link, error: linkError }, { data: country, error: countryError }] = await Promise.all([
    db.from('payment_links').select('space_id').eq('id', paymentLinkId).maybeSingle(),
    db.from('countries').select('code').eq('code', identity.country).maybeSingle(),
  ])
  if (linkError) throw linkError
  if (!link) throw new TestCheckoutError('Unknown payment link')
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

/**
 * Back to step 1 (decision of 21 Dec): new phone and/or country for the SAME
 * open test session — no new session, its attempts stay attached. The buyer
 * stays the same (identity = e-mail); only the phone and the country change.
 */
export async function updateTestSessionContact(sessionId: string, contact: Contact): Promise<string> {
  const db = createServerClient()
  const { data: session, error } = await db
    .from('checkout_sessions')
    .select('id, status, expires_at, is_test, customer_id, metadata')
    .eq('id', sessionId)
    .maybeSingle()
  if (error) throw error
  if (!session || !session.is_test) throw new TestCheckoutError('Unknown test session')
  if (session.status !== 'ouverte' || new Date(session.expires_at).getTime() <= Date.now()) {
    throw new TestCheckoutError('The session is closed')
  }

  const { data: country, error: countryError } = await db.from('countries').select('code').eq('code', contact.country).maybeSingle()
  if (countryError) throw countryError
  if (!country) throw new TestCheckoutError('Country not supported')

  const { error: customerError } = await db.from('customers').update({ phone: contact.phone }).eq('id', session.customer_id)
  if (customerError) throw customerError
  const metadata = session.metadata && typeof session.metadata === 'object' && !Array.isArray(session.metadata) ? session.metadata : {}
  const { data: updated, error: sessionError } = await db
    .from('checkout_sessions')
    .update({ metadata: { ...metadata, country: contact.country } })
    .eq('id', sessionId)
    .eq('status', 'ouverte')
    .select('id')
  if (sessionError) throw sessionError
  if (updated.length === 0) throw new TestCheckoutError('The session is closed')
  return sessionId
}

export interface TestCheckoutView {
  status: string
  title: string
  price: Money
  /** Methods currently resolved to direct capture or to a redirection (`redirects`: a page or an application opens). */
  choices: { paymentMethodId: string; name: string; redirects: boolean }[]
  /** "Autre moyen de paiement": the gateway's widget, or else its hosted page (31 Dec); null hides it. */
  otherMeans: 'widget' | 'page' | null
  /** The gateway asks for the buyer's name: typed at step 2, never stored. */
  nameRequired: boolean
  /** The last attempt is a redirection still undecided: the page starts on "vérification en cours". */
  redirectPending: boolean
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

  // Link, buyer and gateway depend on the session only: read in parallel.
  const [{ data: link, error: linkError }, { data: customer, error: customerError }, { data: credential, error: credentialError }] =
    await Promise.all([
      db
        .from('payment_links')
        .select('title, base_price_amount, offers!inner(base_price_amount, base_price_currency)')
        .eq('id', session.payment_link_id)
        .single(),
      db.from('customers').select('phone').eq('id', session.customer_id).single(),
      db
        .from('gateway_credentials')
        .select('gateway')
        .eq('space_id', session.space_id)
        .eq('is_default', true)
        .eq('status', 'active')
        .maybeSingle(),
    ])
  if (linkError) throw linkError
  if (customerError) throw customerError
  if (credentialError) throw credentialError
  const amount = validateAmount(Number(link.base_price_amount ?? link.offers.base_price_amount))
  if (amount instanceof Error) throw new TestCheckoutError('The payment link has no valid price')
  const country = (session.metadata as { country?: unknown }).country
  const phone = customer.phone && typeof country === 'string' ? { number: customer.phone, country } : null

  // Only the methods of the country the buyer chose at step 1 (decision of
  // 21 Dec), from our data (payment_methods.country_code) — no country is
  // named here. The widget ("Autre moyen de paiement") covers the rest when the
  // gateway has one.
  // ONE read for every method of the country (capabilities, policies,
  // preferences), decided in memory (21 Dec). Shown only: at the click, the
  // server re-resolves the chosen method — the browser never decides.
  const choices: TestCheckoutView['choices'] = []
  const [methods, gatewayStrategies, gateway, latest] = await Promise.all([
    credential && typeof country === 'string' ? resolveCaptureStrategies(credential.gateway, session.space_id, { countryCode: country }) : [],
    credential ? loadGatewayStrategies(credential.gateway) : null,
    credential ? db.from('gateways').select('direct_requires_customer_name').eq('code', credential.gateway).single() : null,
    db.from('transactions').select('capture_strategy, payment_status').eq('session_id', sessionId).order('created_at', { ascending: false }).limit(1).maybeSingle(),
  ])
  if (gateway?.error) throw gateway.error
  if (latest.error) throw latest.error
  for (const { strategy, paymentMethodId, name } of methods) {
    if (!strategy || strategy === 'widget' || !gatewayStrategies?.has(strategy)) continue
    choices.push({ paymentMethodId, name, redirects: strategy === 'redirect' })
  }
  choices.sort((a, b) => a.name.localeCompare(b.name, 'fr'))

  let otherMeans: TestCheckoutView['otherMeans'] = gatewayStrategies?.has('widget') ? 'widget' : null
  if (credential && !otherMeans && methods.some((m) => m.strategy) && (await loadHostedPageDomain(credential.gateway))) otherMeans = 'page'

  return {
    status: session.status,
    title: link.title,
    price: { amount, currency: link.offers.base_price_currency },
    choices,
    otherMeans,
    nameRequired: gateway?.data.direct_requires_customer_name ?? false,
    redirectPending: latest.data?.capture_strategy === 'redirect' && ['pending', 'processing'].includes(latest.data.payment_status),
    phone,
  }
}
