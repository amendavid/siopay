/**
 * Integration test — runs against a Supabase PREVIEW BRANCH only (.env.test.local;
 * test/integration-setup.ts refuses production). Run: npm run test:integration
 *
 * What only the real database can prove for single-call payments: the
 * reference constraint (0040), the FeexPay reference data (0041, 0042) as the
 * core reads them, the reference written once, and what happens when a refusal
 * and a found reference race each other (decision of 29 Dec). No gateway is
 * ever called: it is simulated.
 */
import { randomUUID } from 'node:crypto'
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { createClient } from '@supabase/supabase-js'

import { loadGatewayStrategies, resolveCaptureStrategies } from '../capture-strategy'
import { startNewAttempt } from '../checkout-payment'
import type { NormalizedStatus, PaymentGateway, ReferenceSearch } from '../gateway'
import { insertSingleCallAttempt, recordGatewayReference, writeTransactionStatus } from '../idempotence'
import { attachMissingReference } from '../missing-reference'

const SKIP = !process.env.NEXT_PUBLIC_SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY

describe.skipIf(SKIP)('single-call payments — real DB', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let db: any
  let userId: string
  let spaceId: string
  let credentialId: string
  let linkId: string
  let sessionId: string
  const ts = Date.now()

  beforeAll(async () => {
    db = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { autoRefreshToken: false, persistSession: false } })
    const must = async (q: PromiseLike<{ data: { id: string } | null; error: unknown }>) => {
      const { data, error } = await q
      if (error) throw error
      return data!.id
    }
    const { data: auth, error } = await db.auth.admin.createUser({ email: `test-single-${ts}@siopay-integration.test`, password: 'unused-test-password', email_confirm: true })
    if (error) throw error
    userId = auth.user.id
    const account = await must(db.from('accounts').insert({ user_id: userId, currency_zone: 'XOF', display_currency: 'XOF' }).select('id').single())
    spaceId = await must(db.from('spaces').insert({ account_id: account, name: 'Space (single call)', slug: `it-single-${ts}` }).select('id').single())
    credentialId = await must(
      db.from('gateway_credentials').insert({ space_id: spaceId, gateway: 'feexpay', credentials_encrypted: Buffer.from('fake'), currency: 'XOF', is_default: true }).select('id').single(),
    )
    const offer = await must(
      db.from('offers').insert({ space_id: spaceId, title: 'Offer (single call)', delivery_config: { type: 'manual' }, base_price_amount: 100, base_price_currency: 'XOF', payment_mode: 'unique' }).select('id').single(),
    )
    linkId = await must(db.from('payment_links').insert({ offer_id: offer, space_id: spaceId, title: 'Link (single call)', slug: `it-single-link-${ts}` }).select('id').single())
    const customer = await must(db.from('customers').insert({ space_id: spaceId, email: `b-${ts}@integration.test` }).select('id').single())
    sessionId = await must(
      db.from('checkout_sessions').insert({ payment_link_id: linkId, customer_id: customer, expires_at: new Date(ts + 3_600_000).toISOString() }).select('id').single(),
    )
  })

  afterAll(async () => {
    if (!db) return
    if (credentialId) await db.from('transactions').delete().eq('gateway_credential_id', credentialId)
    if (sessionId) await db.from('checkout_sessions').delete().eq('id', sessionId)
    if (linkId) await db.from('payment_links').delete().eq('id', linkId)
    if (userId) await db.auth.admin.deleteUser(userId)
  })

  const attempt = (over: Partial<Parameters<typeof insertSingleCallAttempt>[0]> = {}) =>
    insertSingleCallAttempt({
      id: randomUUID(), attempt_key: randomUUID(), capture_strategy: 'direct', payment_method_id: null, session_id: sessionId, space_id: spaceId, gateway_credential_id: credentialId, amount: 100, currency: 'XOF', ...over,
    })

  it('a row without a reference is accepted for a single call ONLY', async () => {
    expect((await attempt()).external_id).toBeNull()
    const row = { session_id: sessionId, space_id: spaceId, gateway_credential_id: credentialId, amount: 100, currency: 'XOF', payment_status: 'pending' }
    for (const over of [
      { external_id: null }, // create_then_capture by default
      // Blank in any way (0043): spaces, tab, line breaks.
      ...['', '  ', '\t', '\n', '\r\n', ' \t\n '].flatMap((external_id) => [{ external_id }, { external_id, initiation_mode: 'single_call' }]),
      { external_id: null, initiation_mode: 'single_call', gateway_credential_id: null },
    ]) {
      expect((await db.from('transactions').insert({ ...row, ...over })).error).toMatchObject({ code: '23514' })
    }
  })

  it('a payment can never succeed without a reference', async () => {
    const { id } = await attempt()
    expect((await db.from('transactions').update({ payment_status: 'succeeded' }).eq('id', id)).error).toMatchObject({ code: '23514' })
  })

  it('the same click twice → refused by the (session, attempt_key) index, before any call', async () => {
    const attempt_key = randomUUID()
    await attempt({ attempt_key })
    await expect(attempt({ attempt_key })).rejects.toMatchObject({ code: '23505', message: expect.stringContaining('transactions_session_attempt_key_unique') })
  })

  it('the reference is written once, and never on two attempts', async () => {
    const [a, b] = [await attempt(), await attempt()]
    const ref = `single-${ts}`
    expect(await recordGatewayReference(a.id, ref)).toBe(true)
    expect(await recordGatewayReference(a.id, ref)).toBe(true)
    expect(await recordGatewayReference(a.id, 'another')).toBe(false)
    expect(await recordGatewayReference(b.id, ref)).toBe(false)
  })

  it('FeexPay data: direct only in a single call, no widget; 6 methods, all active', async () => {
    expect([...(await loadGatewayStrategies('feexpay'))]).toEqual([['direct', 'single_call']])
    expect(Object.fromEntries(await loadGatewayStrategies('fedapay'))).toEqual({ direct: 'create_then_capture', widget: 'create_then_capture' })
    const byCountry = async (countryCode: string) =>
      (await resolveCaptureStrategies('feexpay', spaceId, { countryCode })).filter((m) => m.strategy === 'direct').map((m) => m.gatewayMethodCode)
    expect(await byCountry('BJ')).toEqual(['celtiis_bj', 'moov', 'mtn'])
    expect(await byCountry('TG')).toEqual(['moov_tg', 'togocom_tg'])
    expect(await byCountry('CI')).toEqual(['mtn_ci'])
    expect(await byCountry('SN')).toEqual([])
  })

  it('a method cannot get a strategy its gateway does not have (widget on FeexPay)', async () => {
    const { data } = await db.from('gateway_methods').select('payment_method_id').eq('gateway_code', 'feexpay').limit(1).single()
    const { error } = await db.from('gateway_method_strategies').insert({ gateway_code: 'feexpay', payment_method_id: data.payment_method_id, strategy: 'widget' })
    expect(error).toMatchObject({ code: '23503' })
  })

  // --- Refusal and found reference at the same time (decision of 29 Dec) ------
  const fail = (id: string) => writeTransactionStatus(id, 'pending', 'payment_failed', { failureReason: 'unknown', onlyWithoutReference: true })
  const stored = async (id: string) => (await db.from('transactions').select('payment_status, external_id, failure_reason').eq('id', id).single()).data
  const money = { amount: 100, currency: 'XOF' }

  /** A gateway that refuses every request; the search and the status are given. */
  const gatewayWith = (over: { find?: (tx: string) => Promise<ReferenceSearch>; status?: NormalizedStatus['status']; request?: (tx: string) => Promise<{ externalId: string }> }): PaymentGateway => ({
    name: 'feexpay',
    publicKey: null,
    initiatePayment: async () => Promise.reject(new Error('unused')),
    captureDirect: async () => Promise.reject(new Error('unused')),
    singleCall: {
      requestPayment: ({ transactionId }) => over.request?.(transactionId) ?? Promise.reject(Object.assign(new Error('refused'), { status: 400 })),
      findReference: async ({ transactionId }) => over.find?.(transactionId) ?? { result: 'none' },
    },
    getTransactionStatus: async () => ({ status: over.status ?? 'processing', money, failureReason: 'unknown' }) as NormalizedStatus,
    normalizeFailureReason: () => 'unknown',
  })

  it('order 1: reference written first → the failure does not apply, the attempt is untouched', async () => {
    const { id } = await attempt()
    expect(await recordGatewayReference(id, `race-1-${ts}`)).toBe(true)
    expect(await fail(id)).toBeNull()
    expect(await stored(id)).toEqual({ payment_status: 'pending', external_id: `race-1-${ts}`, failure_reason: null })
  })

  it('order 2: failure written first → the reference found afterwards is kept, the attempt stays failed and is read as such', async () => {
    const before = await attempt()
    expect(await fail(before.id)).toBe('failed')
    const externalId = `race-2-${ts}`
    // The search started while the attempt was still pending.
    const found = await attachMissingReference(before, gatewayWith({ find: async () => ({ result: 'found', externalId }) }))
    expect(found).toMatchObject({ outcome: 'attached', row: { payment_status: 'failed', external_id: externalId } })
    expect(await stored(before.id)).toEqual({ payment_status: 'failed', external_id: externalId, failure_reason: 'unknown' })
  })

  it('both at once, 20 times → the failure is written, or refused with the reference in place; never lost', async () => {
    const attempts = await Promise.all(Array.from({ length: 20 }, () => attempt()))
    await Promise.all(
      attempts.map(async ({ id }, i) => {
        const calls = [() => recordGatewayReference(id, `race-n-${i}-${ts}`), () => fail(id)] as const
        const [attached, failed] = i % 2 ? await Promise.all([calls[0](), calls[1]()]) : (await Promise.all([calls[1](), calls[0]()])).reverse()
        expect(attached).toBe(true)
        expect(await stored(id)).toMatchObject({ payment_status: failed === 'failed' ? 'failed' : 'pending', external_id: `race-n-${i}-${ts}` })
      }),
    )
  })

  describe('through the whole path', () => {
    let mtn: string
    const sessions: string[] = []
    const customers: string[] = []
    beforeAll(async () => {
      const { data, error } = await db.from('gateway_methods').select('payment_method_id').eq('gateway_code', 'feexpay').eq('gateway_method_code', 'mtn').single()
      if (error) throw error
      mtn = data.payment_method_id
    })
    afterAll(async () => {
      if (sessions.length) {
        await db.from('transactions').delete().in('session_id', sessions)
        await db.from('checkout_sessions').delete().in('id', sessions)
      }
      if (customers.length) await db.from('customers').delete().in('id', customers)
      vi.restoreAllMocks()
    })
    const openSession = async (): Promise<string> => {
      const customer = await db.from('customers').insert({ space_id: spaceId, email: `r-${randomUUID()}@integration.test` }).select('id').single()
      if (customer.error) throw customer.error
      customers.push(customer.data.id)
      const { data, error } = await db.from('checkout_sessions').insert({ payment_link_id: linkId, customer_id: customer.data.id, expires_at: new Date(Date.now() + 3_600_000).toISOString() }).select('id').single()
      if (error) throw error
      sessions.push(data.id)
      return data.id
    }
    const click = (session: string, gateway: PaymentGateway) =>
      startNewAttempt(session, randomUUID(), { loadGateway: async () => gateway, refusalSearchDelayMs: 0 }, { paymentMethodId: mtn, phone: { number: '0100000000', country: 'BJ' } })
    const attemptsOf = async (session: string) =>
      (await db.from('transactions').select('id, payment_status, external_id').eq('session_id', session).order('created_at')).data as { id: string; payment_status: string; external_id: string | null }[]
    const statusOf = async (session: string) => (await db.from('checkout_sessions').select('status').eq('id', session).single()).data.status

    it.each([
      ['processing', 'awaiting_confirmation', 'processing', 'ouverte'],
      ['succeeded', 'already_paid', 'succeeded', 'reussie'],
    ] as const)('refused, but another request attaches the payment (%s) before the failure is written → %s', async (status, kind, payment_status, sessionStatus) => {
      const session = await openSession()
      const externalId = `race-path-${status}-${ts}`
      const gateway = gatewayWith({
        status,
        find: async (tx) => {
          expect(await recordGatewayReference(tx, externalId)).toBe(true) // the other request
          return { result: 'none' }
        },
      })
      expect(await click(session, gateway)).toEqual({ kind })
      expect(await attemptsOf(session)).toEqual([{ id: expect.any(String), payment_status, external_id: externalId }])
      expect(await statusOf(session)).toBe(sessionStatus)
    })

    it('two earlier attempts both paid, one without a reference → both succeeded, one double payment, no new attempt', async () => {
      const session = await openSession()
      const lost = await attempt({ session_id: session })
      const second = await attempt({ session_id: session })
      await recordGatewayReference(second.id, `double-b-${ts}`)
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const request = vi.fn()

      expect(await click(session, gatewayWith({ status: 'succeeded', request, find: async () => ({ result: 'found', externalId: `double-a-${ts}` }) }))).toEqual({ kind: 'already_paid' })

      const events = warn.mock.calls.map(([line]) => JSON.parse(String(line)))
      warn.mockRestore()
      expect(request).not.toHaveBeenCalled()
      expect(await attemptsOf(session)).toEqual([
        { id: lost.id, payment_status: 'succeeded', external_id: `double-a-${ts}` },
        { id: second.id, payment_status: 'succeeded', external_id: `double-b-${ts}` },
      ])
      expect(await statusOf(session)).toBe('reussie')
      expect(events.filter((e) => e.event === 'double_payment_on_session')).toEqual([expect.objectContaining({ transactionIds: [lost.id, second.id] })])
      expect(events.map((e) => e.event)).not.toContain('payment_on_closed_attempt')
    })
  })
})
