/**
 * Redirections and hosted page (decisions of 28 and 31 Dec) through the REAL
 * core and the REAL PayDunya adapter: only the network and the database are
 * simulated. The database rules are covered by paydunya.integration.test.ts.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createFakeDb } from '@/test/fake-db'

vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }))
import * as Sentry from '@sentry/nextjs'

const h = vi.hoisted(() => ({ db: null as unknown as { from: (t: string) => unknown } }))
vi.mock('@/lib/db/client', () => ({ createServerClient: () => h.db }))

import { reopenPayment, startNewAttempt, type AttemptChoice } from '../checkout-payment'
import { paymentErrorResponse, paymentResponse } from '../checkout-response'
import { withReadJournal } from '../gateways'
import { createPayDunyaGateway } from '../gateways/paydunya'
import { BUYER, created, invoice, KEYS, KEYS_REFUSED, PAGE, SECRETS } from '../gateways/paydunya/__tests__/fixtures'
import { pollAttempt } from '../polling'

const WAVE = 'https://pay.wave.com/c/cos-1'
const QR = 'https://app.paydunya.com/orange-money?data=1'
const APP = 'https://sugu.orange-sonatel.com/mp/1'
const METHODS: [code: string, strategy: 'direct' | 'redirect', enabled: boolean, country: string, domains: string[]][] = [
  ['wave-senegal', 'redirect', true, 'SN', ['pay.wave.com']],
  ['orange-money-senegal', 'redirect', true, 'SN', ['app.paydunya.com', 'sugu.orange-sonatel.com']],
  ['wizall-senegal', 'redirect', true, 'SN', ['payment.paydunya.com']],
  ['free-money-senegal', 'direct', true, 'SN', []],
  ['expresso-sn', 'direct', false, 'SN', []],
  ['moov-benin', 'direct', true, 'BJ', []],
]
const pick = (code: string): AttemptChoice => ({ paymentMethodId: code, phone: { number: BUYER.phone, country: 'SN' }, customerName: BUYER.name })
const other: AttemptChoice = { phone: { number: BUYER.phone, country: 'SN' } }

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status })
let creations: { invoice: { channels: string[] }; actions: Record<string, string> }[]
let captures: string[]
let reads: number
let onCreate: () => Response
let onCapture: () => Response
let remote: Record<string, unknown>
let seq = 0
const network = vi.fn<typeof fetch>(async (input, init) => {
  const path = new URL(String(input)).pathname
  if (path.endsWith('/checkout-invoice/create')) {
    creations.push(JSON.parse(String(init!.body)))
    return onCreate()
  }
  if (path.includes('/softpay/')) {
    captures.push(path.split('/').pop()!)
    return onCapture()
  }
  reads++
  return json(200, invoice(path.split('/').pop()!, remote))
})
const deps = {
  loadGateway: async (credential: { id: string; gateway: string }) =>
    withReadJournal(createPayDunyaGateway({ credentialId: credential.id, credentials: KEYS, fetch: network }), credential),
}

let fake: ReturnType<typeof createFakeDb>
let spies: ReturnType<typeof vi.spyOn>[]
let answers: string[]
beforeEach(() => {
  vi.clearAllMocks()
  vi.stubEnv('VERCEL_ENV', 'preview')
  vi.stubEnv('VERCEL_BRANCH_URL', 'preview.siopay.test')
  vi.stubEnv('VERCEL_AUTOMATION_BYPASS_SECRET', 'GUARDbypass')
  creations = []
  captures = []
  answers = []
  reads = 0
  remote = {}
  onCreate = () => json(200, created(`tok_${++seq}`))
  onCapture = () => json(200, { success: true, url: WAVE })
  fake = createFakeDb({
    checkout_sessions: [{ id: 'sess', status: 'ouverte', expires_at: new Date(Date.now() + 3_600_000).toISOString(), space_id: 'space', customer_id: 'cust', payment_link_id: 'link', is_test: false }],
    gateway_credentials: [{ id: 'cred', gateway: 'paydunya', space_id: 'space', currency: 'XOF', is_default: true, status: 'active' }],
    payment_links: [{ id: 'link', title: 'Formation', base_price_amount: 200, offers: { base_price_amount: 200, base_price_currency: 'XOF' } }],
    customers: [{ id: 'cust', email: BUYER.email }],
    gateways: [{ code: 'paydunya', direct_phone_keeps_national_prefix: true, direct_phone_includes_dial_code: false, direct_requires_customer_name: true }],
    gateway_strategies: [
      { gateway_code: 'paydunya', strategy: 'direct', initiation_mode: 'create_then_capture', hosted_page_domain: null },
      { gateway_code: 'paydunya', strategy: 'redirect', initiation_mode: 'create_then_capture', hosted_page_domain: 'payment.paydunya.com' },
    ],
    gateway_methods: METHODS.map(([code, strategy, enabled, country, domains]) => ({
      gateway_code: 'paydunya',
      payment_method_id: code,
      gateway_method_code: code,
      payment_link_domains: domains,
      payment_methods: { name: code, country_code: country },
      gateway_method_strategies: [
        { strategy, gateway_method_policies: [{ strategy, is_enabled: enabled, allow_vendor_preference: false }], space_gateway_method_preferences: [] },
      ],
    })),
    countries: [{ code: 'SN', phone_dial_code: '221', phone_number_length: 9, phone_legacy_number_length: null, phone_legacy_prefix: null }],
    transactions: [],
    transaction_payment_links: [],
  })
  h.db = fake
  spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((s) => vi.spyOn(console, s).mockImplementation(() => {}))
})
const emitted = () =>
  JSON.stringify([spies.map((s) => s.mock.calls), vi.mocked(Sentry.captureMessage).mock.calls, vi.mocked(Sentry.captureException).mock.calls.map(([e, c]) => [String(e), c])])
afterEach(() => {
  for (const secret of [...SECRETS, WAVE, QR, APP]) expect(emitted()).not.toContain(secret)
  for (const secret of SECRETS) expect(answers.join()).not.toContain(secret)
  for (const tx of rows()) expect(answers.join()).not.toContain(tx.id)
  spies.forEach((s) => s.mockRestore())
  vi.unstubAllEnvs()
})

type Tx = { id: string; external_id: string; payment_status: string; capture_strategy: string; failure_reason: string | null; poll_count: number; next_poll_at: string; created_at: string }
const rows = () => fake.tables.transactions as unknown as Tx[]
const anomalies = () => spies.flatMap((s) => s.mock.calls).map(([l]) => JSON.parse(String(l)) as Record<string, unknown>).filter((l) => l.event === 'gateway_anomaly')

let click = 0
async function answer(result: Promise<Parameters<typeof paymentResponse>[0]>) {
  const res = await result.then(paymentResponse, paymentErrorResponse)
  const text = await res.text()
  answers.push(text)
  return { status: res.status, body: JSON.parse(text) }
}
const pay = (choice: AttemptChoice, key = `click-${++click}`) => answer(startNewAttempt('sess', key, deps, choice))
const reopen = () => answer(reopenPayment('sess', deps))

describe('redirection from the capture', () => {
  it('Wave: one invoice, one SoftPay call, the link to the browser; the row is written with its reference', async () => {
    expect(await pay(pick('wave-senegal'))).toEqual({ status: 200, body: { redirect: { url: WAVE, mobileUrl: null } } })
    expect(captures).toEqual(['wave-senegal'])
    expect(rows()).toHaveLength(1)
    expect(rows()[0]).toMatchObject({ payment_status: 'pending', capture_strategy: 'redirect', external_id: expect.stringMatching(/^tok_/) })
    expect(anomalies()).toEqual([])
  })

  it('addresses: the bypass secret on the webhook only, the session in the return path', async () => {
    await pay(pick('wave-senegal'))
    expect(creations[0].actions).toEqual({
      callback_url: 'https://preview.siopay.test/api/webhooks/paydunya?x-vercel-protection-bypass=GUARDbypass',
      return_url: 'https://preview.siopay.test/checkout/sess/return',
      cancel_url: 'https://preview.siopay.test/checkout/sess/return',
    })
  })

  it('Orange Sénégal: QR page and application link', async () => {
    onCapture = () => json(200, { success: true, url: QR, other_url: { maxit_url: APP, om_url: APP } })
    expect((await pay(pick('orange-money-senegal'))).body).toEqual({ redirect: { url: QR, mobileUrl: APP } })
  })

  it('reopening: a GET first, then the SAME link, never a new request', async () => {
    await pay(pick('wave-senegal'))
    expect((await reopen()).body).toEqual({ redirect: { url: WAVE, mobileUrl: null } })
    expect(reads).toBe(1)
    expect([creations.length, captures.length]).toEqual([1, 1])
  })

  it('reopening once paid → "already paid", no link', async () => {
    await pay(pick('wave-senegal'))
    remote = { status: 'completed' }
    expect((await reopen()).body).toEqual({ alreadyPaid: true })
    expect(rows()[0].payment_status).toBe('succeeded')
  })

  it('same click received twice → the same link, one invoice', async () => {
    await pay(pick('wave-senegal'), 'same')
    expect((await pay(pick('wave-senegal'), 'same')).body).toEqual({ redirect: { url: WAVE, mobileUrl: null } })
    expect(creations).toHaveLength(1)
  })

  it('unknown domain → redirected all the same, with a journal line (never the link)', async () => {
    onCapture = () => json(200, { success: true, url: 'https://new.wave.example/secret-path' })
    expect((await pay(pick('wave-senegal'))).status).toBe(200)
    expect(anomalies()).toEqual([expect.objectContaining({ anomaly: 'unknown_payment_domain', gateway: 'paydunya', method: 'wave-senegal', domain: 'new.wave.example' })])
    expect(emitted()).not.toContain('secret-path')
  })

  it.each([
    ['missing', undefined],
    ['malformed', 'pay.wave.com/c/1'],
    ['not HTTPS', 'http://pay.wave.com/c/1'],
    ['a script', 'javascript:alert(1)'],
  ])('link %s → blocked, buyer told at once, attempt active, never captured again', async (_label, url) => {
    onCapture = () => json(200, { success: true, url })
    expect(await pay(pick('wave-senegal'))).toMatchObject({ status: 422, body: { error: 'capture_rejected' } })
    expect(anomalies()).toEqual([expect.objectContaining({ anomaly: 'payment_link_blocked', fields: ['url'] })])
    expect(rows()[0].payment_status).toBe('pending')
    expect(captures).toHaveLength(1)
  })

  it.each([
    ['refused (422)', () => json(422, { success: false })],
    ['uncertain (success:false)', () => json(200, { success: false })],
  ])('capture %s → buyer told at once, journal line, attempt active', async (_label, respond) => {
    onCapture = respond
    expect(await pay(pick('wave-senegal'))).toMatchObject({ status: 422, body: { error: 'capture_rejected' } })
    expect(anomalies()).toHaveLength(1)
    expect(rows()[0].payment_status).toBe('pending')
  })

  it('the link cannot be kept → the buyer still pays, with an alert', async () => {
    fake.failOnce('transaction_payment_links', 'insert')
    expect((await pay(pick('wave-senegal'))).body).toEqual({ redirect: { url: WAVE, mobileUrl: null } })
    expect(Sentry.captureException).toHaveBeenCalled()
    expect((await reopen()).body).toEqual({ awaitingConfirmation: true })
  })
})

describe('invoice page', () => {
  it('OTP method → the invoice page, no capture call', async () => {
    const { body } = await pay(pick('wizall-senegal'))
    expect(body.redirect.url).toBe(PAGE(rows()[0].external_id))
    expect(captures).toEqual([])
    expect(creations[0].invoice.channels).toEqual(['wizall-senegal'])
  })

  it('"Autre moyen de paiement" → every ACTIVE method of the buyer’s country, nothing else', async () => {
    const { body } = await pay(other)
    expect(body.redirect.url).toBe(PAGE(rows()[0].external_id))
    expect([...creations[0].invoice.channels].sort()).toEqual(['free-money-senegal', 'orange-money-senegal', 'wave-senegal', 'wizall-senegal'])
    expect(captures).toEqual([])
    expect(anomalies()).toEqual([])
  })

  it.each([
    ['no country', {}, 'invalid_phone'],
    ['a country without methods', { phone: { number: '1', country: 'ML' } }, undefined],
  ])('%s → refused before anything is created', async (_label, choice, error) => {
    const res = await pay(choice as AttemptChoice)
    expect(res.status).toBeGreaterThanOrEqual(400)
    if (error) expect(res.body.error).toBe(error)
    expect(creations).toEqual([])
  })
})

describe('direct capture', () => {
  it('phone confirmation, and the invoice page is never given', async () => {
    onCapture = () => json(200, { success: true, message: 'GUARD' })
    expect((await pay(pick('free-money-senegal'))).body).toEqual({ awaitingConfirmation: true })
    expect(fake.tables.transaction_payment_links).toEqual([])
  })

  it('success:false → uncertain: "check your phone", attempt active, never resent', async () => {
    onCapture = () => json(200, { success: false })
    expect((await pay(pick('free-money-senegal'))).body).toEqual({ awaitingConfirmation: true })
    expect(rows()[0].payment_status).toBe('pending')
    expect(captures).toHaveLength(1)
  })

  it('disabled method → refused, nothing created', async () => {
    expect((await pay(pick('expresso-sn'))).status).toBeGreaterThanOrEqual(400)
    expect(creations).toEqual([])
  })
})

describe('keys refused (code 1001)', () => {
  const vendorAlert = () => vi.mocked(Sentry.captureMessage).mock.calls.filter(([m]) => /Vendor keys refused/.test(String(m)))

  it('at creation → vendor alert, no attempt written', async () => {
    onCreate = () => json(200, KEYS_REFUSED)
    expect(await pay(pick('wave-senegal'))).toMatchObject({ status: 422, body: { error: 'initiation_rejected' } })
    expect(rows()).toEqual([])
    expect(vendorAlert()).toHaveLength(1)
  })

  it('at capture → vendor alert, attempt failed at once', async () => {
    onCapture = () => json(200, KEYS_REFUSED)
    expect((await pay(pick('wave-senegal'))).status).toBe(422)
    expect(rows()[0]).toMatchObject({ payment_status: 'failed', failure_reason: 'unknown' })
    expect(vendorAlert()).toHaveLength(1)
  })
})

describe('polling', () => {
  const poll = () => pollAttempt({ ...rows()[0], credential: { id: 'cred', gateway: 'paydunya' } } as never, deps)

  it('cancelled invoice → never failed; expired at the last check, without alert', async () => {
    await pay(pick('wave-senegal'))
    remote = { status: 'cancelled' }
    await poll()
    expect(['pending', 'processing']).toContain(rows()[0].payment_status)
    Object.assign(fake.tables.transactions[0], { poll_count: 6 })
    await poll()
    expect(rows()[0].payment_status).toBe('expired')
    expect(Sentry.captureMessage).not.toHaveBeenCalled()
  })

  it('completed → succeeded, session paid', async () => {
    await pay(pick('wave-senegal'))
    remote = { status: 'completed' }
    await poll()
    expect(rows()[0].payment_status).toBe('succeeded')
    expect(fake.tables.checkout_sessions[0].status).toBe('reussie')
  })
})
