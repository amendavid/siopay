/**
 * PayDunya against a real preview branch: migration 0044 (data and rules) and
 * the real PostgREST queries of the redirection path. Only PayDunya's answers
 * are simulated: no payment is ever requested.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest'
import { createClient } from '@supabase/supabase-js'

vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }))

import { loadGatewayStrategies, loadHostedPageDomain, resolveCaptureStrategies } from '../capture-strategy'
import { InvalidPhoneError, reopenPayment, startNewAttempt, type AttemptChoice } from '../checkout-payment'
import { PAYDUNYA_METHODS } from '../gateways/paydunya/config'
import { createPayDunyaGateway } from '../gateways/paydunya'
import { BUYER, created, invoice, KEYS, PAGE } from '../gateways/paydunya/__tests__/fixtures'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let db: any
const WAVE = 'https://pay.wave.com/c/cos-test'
const ts = Date.now()
let userId: string
let spaceId: string
let credentialId: string
let paymentLinkId: string
let seq = 0
const channels: string[][] = []
const softpay: { path: string; body: Record<string, string> }[] = []
let remoteStatus = 'pending'

const network = vi.fn<typeof fetch>(async (input, init) => {
  const path = new URL(String(input)).pathname
  const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 })
  if (path.endsWith('/create')) {
    channels.push(JSON.parse(String(init!.body)).invoice.channels)
    return json(created(`it-${ts}-${++seq}`))
  }
  if (path.includes('/softpay/')) {
    softpay.push({ path: path.split('/').pop()!, body: JSON.parse(String(init!.body)) })
    return json({ success: true, url: WAVE })
  }
  return json(invoice(path.split('/').pop()!, { status: remoteStatus }))
})
const deps = { loadGateway: async () => createPayDunyaGateway({ credentialId, credentials: KEYS, fetch: network }) }

async function must<T>(query: PromiseLike<{ data: T; error: unknown }>): Promise<T> {
  const { data, error } = await query
  if (error) throw error
  return data
}
const methodId = async (code: string): Promise<string> =>
  (await must<{ payment_method_id: string }>(db.from('gateway_methods').select('payment_method_id').eq('gateway_code', 'paydunya').eq('gateway_method_code', code).single())).payment_method_id
/** One buyer per session: a buyer has a single active session per link. */
const newSession = async (): Promise<string> => {
  const customer = await must<{ id: string }>(db.from('customers').insert({ space_id: spaceId, email: `it-pdy-${ts}-${crypto.randomUUID()}@example.test` }).select('id').single())
  const values = { space_id: spaceId, customer_id: customer.id, payment_link_id: paymentLinkId, expires_at: new Date(Date.now() + 3_600_000).toISOString() }
  return (await must<{ id: string }>(db.from('checkout_sessions').insert(values).select('id').single())).id
}

beforeAll(async () => {
  db = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { autoRefreshToken: false, persistSession: false } })
  const auth = await db.auth.admin.createUser({ email: `test-pdy-${ts}@siopay-integration.test`, password: 'unused-test-password', email_confirm: true })
  if (auth.error) throw auth.error
  userId = auth.data.user.id
  const row = async (table: string, values: Record<string, unknown>) => (await must<{ id: string }>(db.from(table).insert(values).select('id').single())).id
  const accountId = await row('accounts', { user_id: userId, currency_zone: 'XOF', display_currency: 'XOF' })
  spaceId = await row('spaces', { account_id: accountId, name: 'Space (paydunya)', slug: `it-pdy-space-${ts}` })
  credentialId = await row('gateway_credentials', { space_id: spaceId, gateway: 'paydunya', credentials_encrypted: Buffer.from('fake'), currency: 'XOF', is_default: true })
  const offerId = await row('offers', { space_id: spaceId, title: 'Offer', delivery_config: { type: 'manual' }, base_price_amount: 200, base_price_currency: 'XOF', payment_mode: 'unique' })
  paymentLinkId = await row('payment_links', { offer_id: offerId, space_id: spaceId, title: 'Link', slug: `it-pdy-link-${ts}` })
})
afterAll(async () => {
  await db.from('transactions').delete().eq('space_id', spaceId)
  await db.from('events').delete().eq('space_id', spaceId)
  await db.from('checkout_sessions').delete().eq('space_id', spaceId)
  await db.from('customers').delete().eq('space_id', spaceId)
  await db.from('payment_links').delete().eq('space_id', spaceId)
  await db.from('offers').delete().eq('space_id', spaceId)
  await db.from('gateway_credentials').delete().eq('space_id', spaceId)
  await db.from('spaces').delete().eq('id', spaceId)
  await db.from('accounts').delete().eq('user_id', userId)
  await db.auth.admin.deleteUser(userId)
})
beforeEach(() => {
  vi.stubEnv('VERCEL_ENV', 'preview')
  vi.stubEnv('VERCEL_BRANCH_URL', 'preview.siopay.test')
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  channels.length = 0
  softpay.length = 0
  remoteStatus = 'pending'
})

describe('migration 0044 — data', () => {
  it('the methods of the database and of the adapter are the same, with the same kind of capture', async () => {
    const rows = await must<{ gateway_method_code: string; payment_link_domains: string[]; gateway_method_strategies: { strategy: string }[] }[]>(
      db.from('gateway_methods').select('gateway_method_code, payment_link_domains, gateway_method_strategies(strategy)').eq('gateway_code', 'paydunya'),
    )
    expect(rows.map((r) => r.gateway_method_code).sort()).toEqual([...PAYDUNYA_METHODS.keys()].sort())
    for (const r of rows) {
      const method = PAYDUNYA_METHODS.get(r.gateway_method_code)!
      const redirects = method.capture === 'invoice_page' || method.link
      expect(r.gateway_method_strategies, r.gateway_method_code).toEqual([{ strategy: redirects ? 'redirect' : 'direct' }])
      expect(r.payment_link_domains.length > 0, r.gateway_method_code).toBe(redirects)
    }
  })

  it('all active except MTN Bénin, disabled with its reason', async () => {
    const policies = await must<{ payment_method_id: string; is_enabled: boolean }[]>(db.from('gateway_method_policies').select('payment_method_id, is_enabled').eq('gateway_code', 'paydunya'))
    expect(policies).toHaveLength(16)
    expect(policies.filter((p) => !p.is_enabled)).toEqual([{ payment_method_id: await methodId('mtn-benin'), is_enabled: false }])
  })

  it.each([
    ['BJ', ['celtiis-cash', 'moov-benin']],
    ['TG', ['moov-togo', 't-money-togo']],
    ['CI', ['djamo-ci', 'moov-ci', 'mtn-ci', 'orange-money-ci', 'wave-ci']],
    ['SN', ['djamo-sn', 'expresso-sn', 'free-money-senegal', 'orange-money-senegal', 'wave-senegal', 'wizall-senegal']],
  ])('%s → exactly its active methods', async (countryCode, expected) => {
    const methods = await resolveCaptureStrategies('paydunya', spaceId, { countryCode })
    expect(methods.filter((m) => m.strategy).map((m) => m.gatewayMethodCode).sort()).toEqual(expected)
  })

  it('a hosted page for PayDunya, none for the others; no widget for PayDunya', async () => {
    expect(await loadHostedPageDomain('paydunya')).toBe('payment.paydunya.com')
    expect(await loadHostedPageDomain('feexpay')).toBeNull()
    expect(await loadHostedPageDomain('fedapay')).toBeNull()
    expect((await loadGatewayStrategies('paydunya')).has('widget')).toBe(false)
  })
})

describe('payment links — rules held by the database', () => {
  it('HTTPS only, one line per attempt, deleted with it, unreadable without the service role', async () => {
    const session = await newSession()
    await startNewAttempt(session, crypto.randomUUID(), deps, { paymentMethodId: await methodId('wave-senegal'), phone: { number: BUYER.phone, country: 'SN' }, customerName: BUYER.name })
    const tx = await must<{ id: string }>(db.from('transactions').select('id').eq('session_id', session).single())
    const links = () => db.from('transaction_payment_links').select('url, mobile_url').eq('transaction_id', tx.id)
    expect(await must(links())).toEqual([{ url: WAVE, mobile_url: null }])

    const second = await db.from('transaction_payment_links').insert({ transaction_id: tx.id, url: WAVE })
    expect(second.error?.code).toBe('23505')
    const plain = await db.from('transaction_payment_links').update({ url: 'http://pay.wave.com' }).eq('transaction_id', tx.id).select('id')
    expect(plain.error?.code).toBe('23514')

    await must(db.from('transactions').delete().eq('id', tx.id))
    expect(await must(links())).toEqual([])
  })
})

describe('the redirection path on the real queries', () => {
  const choice = async (code: string, over: Partial<AttemptChoice> = {}): Promise<AttemptChoice> => ({
    paymentMethodId: await methodId(code),
    phone: { number: `+221 ${BUYER.phone}`, country: 'SN' },
    customerName: BUYER.name,
    ...over,
  })

  it('Wave: link given, kept, given again on reopening, then paid', async () => {
    const session = await newSession()
    const expected = { kind: 'redirect', links: { url: WAVE, mobileUrl: null } }
    expect(await startNewAttempt(session, crypto.randomUUID(), deps, await choice('wave-senegal'))).toEqual(expected)
    // National number, dial code removed (rules of 0044).
    expect(softpay).toEqual([{ path: 'wave-senegal', body: expect.objectContaining({ wave_senegal_phone: BUYER.phone }) }])
    expect(await reopenPayment(session, deps)).toEqual(expected)
    expect(softpay).toHaveLength(1)

    remoteStatus = 'completed'
    expect(await reopenPayment(session, deps)).toEqual({ kind: 'already_paid' })
    const tx = await must(db.from('transactions').select('payment_status, capture_strategy, initiation_mode').eq('session_id', session).single())
    expect(tx).toEqual({ payment_status: 'succeeded', capture_strategy: 'redirect', initiation_mode: 'create_then_capture' })
  })

  it('hosted page: the active methods of the country, never MTN Bénin', async () => {
    const session = await newSession()
    const result = await startNewAttempt(session, crypto.randomUUID(), deps, { phone: { number: '0100000000', country: 'BJ' } })
    expect(result).toEqual({ kind: 'redirect', links: { url: PAGE(`it-${ts}-${seq}`), mobileUrl: null } })
    expect(channels.map((c) => [...c].sort())).toEqual([['celtiis-cash', 'moov-benin']])
  })

  it('Senegalese number of the wrong length → refused before anything is created', async () => {
    const session = await newSession()
    await expect(startNewAttempt(session, crypto.randomUUID(), deps, await choice('wave-senegal', { phone: { number: '7700', country: 'SN' } }))).rejects.toBeInstanceOf(InvalidPhoneError)
    expect(channels).toEqual([])
  })
})
