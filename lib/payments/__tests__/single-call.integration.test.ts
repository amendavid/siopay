/**
 * Integration test — runs against a Supabase PREVIEW BRANCH only (.env.test.local;
 * test/integration-setup.ts refuses production). Run: npm run test:integration
 *
 * What only the real database can prove for single-call payments: the
 * reference constraint (0040), the FeexPay reference data (0041, 0042) as the
 * core reads them, the reference written once, and what happens when a refusal
 * and a found reference race each other (decisions of 29 and 30 Dec). No gateway is
 * ever called: it is simulated.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { createClient } from '@supabase/supabase-js'

// The real client, except for the operations `outage.when` picks: they fail
// like a lost connection, without reaching the database.
type Outage = null | ((table: string, op: string, values: Record<string, unknown>) => boolean)
const outage = vi.hoisted(() => ({ when: null as Outage, perInstance: null as null | (() => { when: Outage } | undefined) }))
vi.mock('@/lib/db/client', async (importActual) => {
  const actual = await importActual<typeof import('@/lib/db/client')>()
  const failed = { data: null, error: { code: '57P01', message: 'simulated outage' } }
  const broken: object = new Proxy({}, { get: (_t, key) => (key === 'then' ? (resolve: (v: unknown) => void) => resolve(failed) : () => broken) })
  return {
    ...actual,
    createServerClient: () => {
      const client = actual.createServerClient()
      const from = client.from.bind(client) as unknown as (table: string) => Record<string, (...args: unknown[]) => unknown>
      const wrapped = (table: string) => {
        const builder = from(table)
        for (const op of ['select', 'update'] as const) {
          const run = builder[op].bind(builder)
          builder[op] = (...args) => ((outage.perInstance?.() ?? outage).when?.(table, op, (args[0] ?? {}) as Record<string, unknown>) ? broken : run(...args))
        }
        return builder
      }
      return Object.assign(client, { from: wrapped })
    },
  }
})

import { loadGatewayStrategies, resolveCaptureStrategies } from '../capture-strategy'
import { startNewAttempt } from '../checkout-payment'
import { createFeexPayGateway } from '../gateways/feexpay'
import { API_KEY, payment, SHOP } from '../gateways/feexpay/__tests__/fixtures'
import type { NormalizedStatus, PaymentGateway, ReferenceSearch } from '../gateway'
import { insertSingleCallAttempt, recordGatewayReference, recoverFailedAttempt, writeTransactionStatus } from '../idempotence'
import { attachMissingReference } from '../missing-reference'
import { pollDueAttempts } from '../polling'
import { verifyAndFetchStatus } from '../verify-transaction'
import { handleGatewayWebhook } from '../webhook'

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

  it('order 2, payment failed there too: failure written first → the reference found afterwards is kept, the attempt stays failed and is read as such', async () => {
    const before = await attempt()
    expect(await fail(before.id)).toBe('failed')
    const externalId = `race-2-${ts}`
    // The search started while the attempt was still pending.
    const found = await attachMissingReference(before, gatewayWith({ find: async () => ({ result: 'found', externalId, status: 'failed' }) }))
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

  it('the way out of failed is closed to everything but a single call failed WITHOUT a reference (decision of 30 Dec)', async () => {
    const base = { session_id: sessionId, space_id: spaceId, gateway_credential_id: credentialId, amount: 100, currency: 'XOF' }
    const insert = async (over: Record<string, unknown>) => {
      const { data, error } = await db.from('transactions').insert({ ...base, ...over }).select('id').single()
      if (error) throw error
      return data.id as string
    }
    const failed = { payment_status: 'failed', failure_reason: 'unknown' }
    const closed = [
      await insert({ ...failed, initiation_mode: 'single_call', external_id: `kept-a-${ts}` }), // failed WITH its reference
      await insert({ ...failed, external_id: `kept-b-${ts}` }), // create_then_capture
      await insert({ payment_status: 'pending', initiation_mode: 'single_call', external_id: null }),
      await insert({ payment_status: 'expired', initiation_mode: 'single_call', external_id: null }),
    ]
    const before = await Promise.all(closed.map(stored))
    for (const [i, id] of closed.entries()) {
      for (const status of ['succeeded', 'processing'] as const) expect(await recoverFailedAttempt(id, `way-out-${i}-${ts}`, status)).toBeNull()
    }
    expect(await Promise.all(closed.map(stored))).toEqual(before)

    // The only one: recorded once, and never with the reference of another attempt.
    const open = await insert({ ...failed, initiation_mode: 'single_call', external_id: null })
    expect(await recoverFailedAttempt(open, `kept-a-${ts}`, 'succeeded')).toBeNull()
    expect(await recoverFailedAttempt(open, `kept-a-${ts}`, 'processing')).toBeNull()
    expect(await stored(open)).toEqual({ payment_status: 'failed', external_id: null, failure_reason: 'unknown' })
    expect(await recoverFailedAttempt(open, `way-out-${ts}`, 'succeeded')).toMatchObject({ id: open, payment_status: 'succeeded', external_id: `way-out-${ts}` })
    expect(await recoverFailedAttempt(open, `way-out-${ts}`, 'processing')).toBeNull()
    expect(await stored(open)).toEqual({ payment_status: 'succeeded', external_id: `way-out-${ts}`, failure_reason: null })
  })

  it('a webhook on a failed attempt whose reference is known → no GET, still failed', async () => {
    const { id } = await attempt()
    await fail(id)
    await recordGatewayReference(id, `hook-${ts}`)
    const getTransactionStatus = vi.fn()
    expect(await verifyAndFetchStatus(`hook-${ts}`, { getTransactionStatus })).toEqual({ decision: 'ignored_terminal' })
    expect(getTransactionStatus).not.toHaveBeenCalled()
    expect((await stored(id)).payment_status).toBe('failed')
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

    // --- A PAID payment and the failure race each other (decision of 30 Dec) ---
    /** Polls this one attempt; `during` runs while the gateway is being searched. */
    const pollPaid = async (id: string, externalId: string, during: () => Promise<unknown>) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      // Only this attempt is due: the others of the credential are not touched.
      await db.from('transactions').update({ next_poll_at: new Date(Date.now() + 3_600_000).toISOString() }).eq('gateway_credential_id', credentialId).neq('id', id)
      await db.from('transactions').update({ next_poll_at: new Date(Date.now() - 1_000).toISOString() }).eq('id', id)
      const find = async (): Promise<ReferenceSearch> => {
        await during()
        return { result: 'found', externalId, status: 'succeeded' }
      }
      const summary = await pollDueAttempts({ deps: { loadGateway: async () => gatewayWith({ status: 'succeeded', find }) }, credentialIds: [credentialId] })
      const events = warn.mock.calls.map(([line]) => JSON.parse(String(line)).event as string)
      warn.mockRestore()
      expect(summary).toMatchObject({ selected: 1, resolved: 1, errors: 0 })
      return events
    }

    it('paid, order 1: reference written first → the failure does not apply, succeeded by the usual path', async () => {
      const session = await openSession()
      const { id } = await attempt({ session_id: session })
      const externalId = `paid-1-${ts}`
      const events = await pollPaid(id, externalId, async () => {
        expect(await recordGatewayReference(id, externalId)).toBe(true)
        expect(await fail(id)).toBeNull()
      })
      expect(await stored(id)).toEqual({ payment_status: 'succeeded', external_id: externalId, failure_reason: null })
      expect(await statusOf(session)).toBe('reussie')
      expect(events).toEqual([])
    })

    it('paid, order 2: failure written first → recovered to succeeded, session paid, reported', async () => {
      const session = await openSession()
      const { id } = await attempt({ session_id: session })
      const events = await pollPaid(id, `paid-2-${ts}`, async () => expect(await fail(id)).toBe('failed'))
      expect(await stored(id)).toEqual({ payment_status: 'succeeded', external_id: `paid-2-${ts}`, failure_reason: null })
      expect(await statusOf(session)).toBe('reussie')
      expect(events).toEqual(['payment_recovered_on_failed_attempt'])
    })

    it('paid, order 2, session already paid by another attempt → recorded, usual double payment report', async () => {
      const session = await openSession()
      const first = await attempt({ session_id: session })
      const second = await attempt({ session_id: session })
      await recordGatewayReference(second.id, `paid-other-${ts}`)
      const events = await pollPaid(first.id, `paid-3-${ts}`, async () => {
        await fail(first.id)
        const paid = { getTransactionStatus: async () => ({ status: 'succeeded' as const }) }
        expect(await verifyAndFetchStatus(`paid-other-${ts}`, paid, 0)).toMatchObject({ decision: 'status_written' })
      })
      expect((await attemptsOf(session)).map((a) => a.payment_status)).toEqual(['succeeded', 'succeeded'])
      expect(await statusOf(session)).toBe('reussie')
      expect(events).toEqual(['payment_recovered_on_failed_attempt', 'double_payment_on_session'])
    })

    it('paid, order 2, found by a new click → already paid, nothing sent', async () => {
      const session = await openSession()
      const { id } = await attempt({ session_id: session })
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const request = vi.fn()
      const find = async (): Promise<ReferenceSearch> => {
        await fail(id)
        return { result: 'found', externalId: `paid-4-${ts}`, status: 'succeeded' }
      }
      expect(await click(session, gatewayWith({ request, find }))).toEqual({ kind: 'already_paid' })
      warn.mockRestore()
      expect(request).not.toHaveBeenCalled()
      expect(await attemptsOf(session)).toEqual([{ id, payment_status: 'succeeded', external_id: `paid-4-${ts}` }])
    })

    // --- The same race with a PENDING payment (decision of 30 Dec) ---
    /** The failure and the search race; the payment is still pending at the gateway. */
    const pendingFound = (row: Awaited<ReturnType<typeof attempt>>, externalId: string, during: () => Promise<unknown> = async () => {}) =>
      attachMissingReference(row, gatewayWith({ find: async () => (await during(), { result: 'found', externalId, status: 'processing' }) }))
    const quietly = async <T>(run: () => Promise<T>): Promise<{ result: T; events: string[] }> => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        const result = await run()
        return { result, events: warn.mock.calls.map(([line]) => JSON.parse(String(line)).event as string) }
      } finally {
        warn.mockRestore()
      }
    }
    /** One polling run with only this attempt due. */
    const pollOnce = async (id: string, status: NormalizedStatus['status']) => {
      await db.from('transactions').update({ next_poll_at: new Date(Date.now() + 3_600_000).toISOString() }).eq('gateway_credential_id', credentialId).neq('id', id)
      await db.from('transactions').update({ next_poll_at: new Date(Date.now() - 1_000).toISOString() }).eq('id', id)
      return pollDueAttempts({ deps: { loadGateway: async () => gatewayWith({ status }) }, credentialIds: [credentialId] })
    }
    /** An attempt failed first, then found pending: active again. */
    const resumed = async (name: string) => {
      const session = await openSession()
      const row = await attempt({ session_id: session })
      const externalId = `${name}-${ts}`
      const { result, events } = await quietly(() => pendingFound(row, externalId, async () => expect(await fail(row.id)).toBe('failed')))
      expect(result).toMatchObject({ outcome: 'attached', row: { payment_status: 'processing', external_id: externalId } })
      expect(await stored(row.id)).toEqual({ payment_status: 'processing', external_id: externalId, failure_reason: null })
      expect(await statusOf(session)).toBe('ouverte')
      expect(events).toEqual(['payment_recovered_on_failed_attempt'])
      return { session, id: row.id, externalId }
    }

    it('pending, order 1: reference written first → the failure does not apply, nothing to recover', async () => {
      const row = await attempt({ session_id: await openSession() })
      const { result, events } = await quietly(() => pendingFound(row, `pend-1-${ts}`))
      expect(result).toMatchObject({ outcome: 'attached', row: { payment_status: 'pending' } })
      expect(await fail(row.id)).toBeNull()
      expect(await stored(row.id)).toEqual({ payment_status: 'pending', external_id: `pend-1-${ts}`, failure_reason: null })
      expect(events).toEqual([])
    })

    it('pending, order 2 → active again; paid afterwards → settled by polling on its usual schedule', async () => {
      const { session, id } = await resumed('pend-2')
      expect(await pollOnce(id, 'processing')).toMatchObject({ selected: 1, rescheduled: 1 })
      expect(await pollOnce(id, 'succeeded')).toMatchObject({ selected: 1, resolved: 1 })
      expect((await stored(id)).payment_status).toBe('succeeded')
      expect(await statusOf(session)).toBe('reussie')
    })

    it('pending, order 2 → active again; paid afterwards → settled by a webhook, status from the GET', async () => {
      const { session, id, externalId } = await resumed('pend-3')
      const getTransactionStatus = vi.fn(async () => ({ status: 'succeeded' as const }))
      expect(await verifyAndFetchStatus(externalId, { getTransactionStatus })).toMatchObject({ decision: 'status_written', newStatus: 'succeeded' })
      expect(getTransactionStatus).toHaveBeenCalledTimes(1)
      expect((await stored(id)).payment_status).toBe('succeeded')
      expect(await statusOf(session)).toBe('reussie')
    })

    it('pending, order 2 → active again; never paid → expired at the last check, like any attempt', async () => {
      const { session, id } = await resumed('pend-4')
      await db.from('transactions').update({ poll_count: 6 }).eq('id', id)
      expect(await pollOnce(id, 'processing')).toMatchObject({ selected: 1, expired: 1 })
      expect((await stored(id)).payment_status).toBe('expired')
      expect(await statusOf(session)).toBe('ouverte')
    })

    it('pending, order 2, another attempt paid meanwhile; then both paid → usual double payment report', async () => {
      const { session, id } = await resumed('pend-5')
      const other = await attempt({ session_id: session })
      await recordGatewayReference(other.id, `pend-5-other-${ts}`)
      const { events } = await quietly(async () => {
        const paid = { getTransactionStatus: async () => ({ status: 'succeeded' as const }) }
        await verifyAndFetchStatus(`pend-5-other-${ts}`, paid, 0)
        expect((await pollOnce(id, 'processing')).expired).toBe(1) // sibling of a paid attempt
        await verifyAndFetchStatus(`pend-5-${ts}`, paid, 0) // late webhook
      })
      expect((await attemptsOf(session)).map((a) => a.payment_status)).toEqual(['succeeded', 'succeeded'])
      expect(events).toContain('double_payment_on_session')
    })

    it('pending, both at once, 20 times → always active with its reference, never left failed', async () => {
      const session = await openSession()
      const attempts = await Promise.all(Array.from({ length: 20 }, () => attempt({ session_id: session })))
      const { events } = await quietly(async () => {
        const failures = await Promise.all(
          attempts.map(async (row, i) => {
            const search = () => pendingFound(row, `pend-n-${i}-${ts}`)
            const [first, second] = i % 2 ? [search, () => fail(row.id)] : [() => fail(row.id), search]
            const results = await Promise.all([first(), second()])
            const failed = results[i % 2 ? 1 : 0]
            expect(await stored(row.id)).toEqual({ payment_status: failed === 'failed' ? 'processing' : 'pending', external_id: `pend-n-${i}-${ts}`, failure_reason: null })
            return failed
          }),
        )
        return failures
      })
      expect(new Set(events).size).toBeLessThanOrEqual(1)
    })

    it('paid, both at once, 20 times → the payment is never lost', async () => {
      const session = await openSession()
      const attempts = await Promise.all(Array.from({ length: 20 }, () => attempt({ session_id: session })))
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      await Promise.all(
        attempts.map(async (row, i) => {
          const externalId = `paid-n-${i}-${ts}`
          const search = () => attachMissingReference(row, gatewayWith({ find: async () => ({ result: 'found', externalId, status: 'succeeded' }) }))
          const [found, failed] = i % 2 ? await Promise.all([search(), fail(row.id)]) : (await Promise.all([fail(row.id), search()])).reverse() as [Awaited<ReturnType<typeof search>>, string | null]
          // Failed first → recovered; otherwise still active with its reference (or expired as the sibling of a paid one).
          const now = await stored(row.id)
          expect(found.outcome).toBe('attached')
          expect(now.external_id).toBe(externalId)
          if (failed === 'failed') expect(now.payment_status).toBe('succeeded')
          else expect(['pending', 'expired']).toContain(now.payment_status)
        }),
      )
      warn.mockRestore()
    })

    // --- Proven, but the database fails (decision of 30 Dec) ---
    it('two successes, the second write fails → error, nothing expired; next pass → both recorded, double payment reported', async () => {
      const session = await openSession()
      const a = await attempt({ session_id: session })
      const b = await attempt({ session_id: session })
      await recordGatewayReference(a.id, `unwritten-a-${ts}`)
      await recordGatewayReference(b.id, `unwritten-b-${ts}`)
      const request = vi.fn()
      let writes = 0
      outage.when = (table, op, values) => table === 'transactions' && op === 'update' && values.payment_status === 'succeeded' && ++writes >= 2
      const first = await quietly(async () => {
        expect(await click(session, gatewayWith({ status: 'succeeded', request }))).toEqual({ kind: 'verification_in_progress' })
      }).finally(() => (outage.when = null))
      expect((await attemptsOf(session)).map((t) => t.payment_status)).toEqual(['succeeded', 'pending'])
      expect(await statusOf(session)).toBe('ouverte')
      expect(first.events).toEqual([])

      const next = await quietly(() => pollOnce(b.id, 'succeeded'))
      expect(next.result).toMatchObject({ selected: 1, resolved: 1 })
      expect((await attemptsOf(session)).map((t) => t.payment_status)).toEqual(['succeeded', 'succeeded'])
      expect(await statusOf(session)).toBe('reussie')
      expect(next.events).toEqual(['double_payment_on_session'])
      expect(request).not.toHaveBeenCalled()
    })

    it('recovered from failed, then every later read of it fails → recorded, session paid, no new request', async () => {
      const session = await openSession()
      const row = await attempt({ session_id: session })
      await fail(row.id)
      const request = vi.fn()
      // Reads by id are counted: the one before the recovery passes, any later one fails.
      let recovered = false
      outage.when = (table, op, values) => {
        if (table !== 'transactions') return false
        if (op === 'update' && values.payment_status === 'succeeded') recovered = true
        return op === 'select' && recovered
      }
      const { result, events } = await quietly(() =>
        attachMissingReference(row, gatewayWith({ find: async () => ({ result: 'found', externalId: `reread-${ts}`, status: 'succeeded' }) })),
      ).finally(() => (outage.when = null))
      expect(result).toMatchObject({ outcome: 'attached', recovered: 'succeeded', row: { id: row.id, payment_status: 'succeeded', external_id: `reread-${ts}` } })
      expect(events).toContain('payment_recovered_on_failed_attempt')
      expect(await statusOf(session)).toBe('reussie')
      expect(await click(session, gatewayWith({ request }))).toEqual({ kind: 'already_paid' })
      expect(request).not.toHaveBeenCalled()
    })

    it('recorded, but the session could not follow → already paid, no new request', async () => {
      const session = await openSession()
      const { id } = await attempt({ session_id: session })
      await recordGatewayReference(id, `unsynced-${ts}`)
      const request = vi.fn()
      outage.when = (table, op) => table === 'checkout_sessions' && op === 'update'
      await verifyAndFetchStatus(`unsynced-${ts}`, { getTransactionStatus: async () => ({ status: 'succeeded' as const }) }, 0).finally(() => (outage.when = null))
      expect((await stored(id)).payment_status).toBe('succeeded')
      expect(await statusOf(session)).toBe('ouverte')
      expect(await click(session, gatewayWith({ request }))).toEqual({ kind: 'already_paid' })
      expect(request).not.toHaveBeenCalled()
      expect(await attemptsOf(session)).toHaveLength(1)
    })

    it('two earlier attempts both paid, one without a reference → both succeeded, one double payment, no new attempt', async () => {
      const session = await openSession()
      const lost = await attempt({ session_id: session })
      const second = await attempt({ session_id: session })
      await recordGatewayReference(second.id, `double-b-${ts}`)
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const request = vi.fn()

      expect(await click(session, gatewayWith({ status: 'succeeded', request, find: async () => ({ result: 'found', externalId: `double-a-${ts}`, status: 'succeeded' }) }))).toEqual({ kind: 'already_paid' })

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

    // --- Unknown status, unusable answer (decisions of 31 Dec) ---
    /** Failed without a reference, then found by a click while its status is unknown. */
    const foundUnknown = async (name: string) => {
      const session = await openSession()
      const { id } = await attempt({ session_id: session })
      await fail(id)
      const externalId = `unknown-${name}-${ts}`
      const request = vi.fn(async (tx: string) => ({ externalId: `new-${tx}` }))
      const find = async (): Promise<ReferenceSearch> => ({ result: 'found', externalId, status: null })
      const { result, events } = await quietly(() => click(session, gatewayWith({ request, find })))
      // Like a pending payment: active again, and the new attempt is not blocked.
      expect(result).toEqual({ kind: 'awaiting_confirmation' })
      expect(await stored(id)).toEqual({ payment_status: 'processing', external_id: externalId, failure_reason: null })
      expect(events).toContain('payment_recovered_on_failed_attempt')
      expect(request).toHaveBeenCalledTimes(1)
      return { session, id, externalId, request }
    }

    it('unknown status → processing; the NEXT CLICK finds it paid → already paid, nothing more is sent', async () => {
      const { session, id, externalId, request } = await foundUnknown('click')
      const gateway = gatewayWith({ request })
      gateway.getTransactionStatus = async (ref) => ({ status: ref === externalId ? 'succeeded' : 'processing', money })
      await quietly(async () => expect(await click(session, gateway)).toEqual({ kind: 'already_paid' }))
      expect(request).toHaveBeenCalledTimes(1)
      expect((await stored(id)).payment_status).toBe('succeeded')
      expect(await statusOf(session)).toBe('reussie')
    })

    it('unknown status → processing; then a WEBHOOK → succeeded, on the authenticated GET', async () => {
      const { session, id, externalId } = await foundUnknown('webhook')
      const getTransactionStatus = vi.fn(async () => ({ status: 'succeeded', money }) as NormalizedStatus)
      const { result } = await quietly(() => handleGatewayWebhook('feexpay', { reference: externalId }, { loadGateway: async () => ({ ...gatewayWith({}), getTransactionStatus }) }))
      expect(result).toMatchObject({ decision: 'status_written', newStatus: 'succeeded' })
      expect(getTransactionStatus).toHaveBeenCalledTimes(1)
      expect((await stored(id)).payment_status).toBe('succeeded')
      expect(await statusOf(session)).toBe('reussie')
    })

    it.each([
      ['amount', { amount: 102 }],
      ['currency', { currency: 'XAF' }],
      ['shop', { shop: 'another-shop' }],
    ])('sibling of a paid session, HTTP 200 but another %s → not expired before its last check', async (_field, over) => {
      const session = await openSession()
      const { id } = await attempt({ session_id: session })
      await db.from('checkout_sessions').update({ status: 'reussie' }).eq('id', session)
      const answer = vi.fn<typeof fetch>(async () => new Response(JSON.stringify(payment({ callback_info: id, status: 'PENDING', ...over })), { status: 200 }))
      const gateway = createFeexPayGateway({ credentialId, credentials: { api_key: API_KEY, shop_id: SHOP }, fetch: answer })
      const check = async () => {
        await db.from('transactions').update({ next_poll_at: new Date(Date.now() + 3_600_000).toISOString() }).eq('gateway_credential_id', credentialId).neq('id', id)
        await db.from('transactions').update({ next_poll_at: new Date(Date.now() - 1_000).toISOString() }).eq('id', id)
        return (await quietly(() => pollDueAttempts({ deps: { loadGateway: async () => gateway }, credentialIds: [credentialId] }))).result
      }
      expect(await check()).toMatchObject({ selected: 1, rescheduled: 1, expired: 0 })
      expect(await stored(id)).toMatchObject({ payment_status: 'pending', external_id: null })
      await db.from('transactions').update({ poll_count: 6 }).eq('id', id)
      expect(await check()).toMatchObject({ selected: 1, expired: 1 })
      expect(answer).toHaveBeenCalledTimes(2)
    })

    // --- Two server instances (decisions of 31 Dec) ---
    describe('two instances without any shared memory', () => {
      type Provider = Parameters<typeof verifyAndFetchStatus>[1]
      const context = new AsyncLocalStorage<{ when: Outage }>()
      /** The payment core loaded afresh: its own module memory, and its own outage. */
      async function instance() {
        vi.resetModules()
        const [verify, polling, checkout, missing] = await Promise.all([import('../verify-transaction'), import('../polling'), import('../checkout-payment'), import('../missing-reference')])
        const own = { when: null as Outage }
        const on = <T>(run: () => Promise<T>) => context.run(own, run)
        return {
          own,
          modules: verify,
          verify: (ref: string, provider: Provider) => on(() => verify.verifyAndFetchStatus(ref, provider, 0)),
          attach: (row: Parameters<typeof attachMissingReference>[0], gateway: PaymentGateway) => on(() => missing.attachMissingReference(row, gateway)),
          click: (session: string, gateway: PaymentGateway) =>
            on(() => checkout.startNewAttempt(session, randomUUID(), { loadGateway: async () => gateway, refusalSearchDelayMs: 0 }, { paymentMethodId: mtn, phone: { number: '0100000000', country: 'BJ' } })),
          /** One polling check of this attempt, as due now. */
          poll: async (id: string, gateway: PaymentGateway) => {
            const { data } = await db.from('transactions').select('id, external_id, initiation_mode, poll_count, next_poll_at, created_at').eq('id', id).single()
            return on(() => polling.pollAttempt({ ...data, credential: { id: credentialId, gateway: 'feexpay' } }, { loadGateway: async () => gateway }))
          },
        }
      }
      let one: Awaited<ReturnType<typeof instance>>
      let two: Awaited<ReturnType<typeof instance>>
      beforeAll(async () => {
        outage.perInstance = () => context.getStore()
        one = await instance()
        two = await instance()
        expect(one.modules.verifyAndFetchStatus).not.toBe(two.modules.verifyAndFetchStatus)
      })
      afterAll(() => void (outage.perInstance = null))

      const PAID: Provider = { getTransactionStatus: async () => ({ status: 'succeeded' }) }
      /** The success cannot be written, nor anything after it: this instance lost the database once it had its answer. */
      const lostAfterAnswer: Outage = (table, op, values) => table === 'transactions' && op === 'update' && ('payment_status' in values || 'next_poll_at' in values)
      const referenced = async (session: string, name: string) => {
        const { id } = await attempt({ session_id: session })
        const externalId = `two-${name}-${ts}`
        await recordGatewayReference(id, externalId)
        return { id, externalId }
      }
      const gate = () => {
        let open!: () => void
        const opened = new Promise<void>((r) => (open = r))
        return { opened, open }
      }
      /** Its first GET read "pending", but the answer only arrives when released; later GETs say paid. */
      const slowPending = (request = vi.fn()) => {
        const [asked, release] = [gate(), gate()]
        let gets = 0
        const gateway = gatewayWith({ request })
        gateway.getTransactionStatus = async () => {
          if (++gets > 1) return { status: 'succeeded', money }
          asked.open()
          await release.opened
          return { status: 'processing', money }
        }
        return { gateway, asked: asked.opened, release: release.open, request }
      }

      it('B paid but not written on one, session synced by the other → B never expired, then recorded with the double payment', async () => {
        const session = await openSession()
        const a = await referenced(session, 'a')
        const b = await referenced(session, 'b')
        one.own.when = lostAfterAnswer
        await quietly(async () => expect(await one.verify(b.externalId, PAID)).toEqual({ decision: 'error', errorName: 'SuccessNotRecorded' }))

        await quietly(async () => expect(await two.verify(a.externalId, PAID)).toMatchObject({ decision: 'status_written' }))
        expect(await statusOf(session)).toBe('reussie')
        expect((await stored(b.id)).payment_status).toBe('pending')

        // Polling asks before expiring. The write fails again: still not expired.
        // The reservation itself passes; only the result cannot be written.
        let claimed = false
        two.own.when = (table, op, values) => {
          if (table === 'transactions' && op === 'update' && 'next_poll_at' in values && !claimed) return !(claimed = true)
          return lostAfterAnswer!(table, op, values)
        }
        await quietly(async () => expect(await two.poll(b.id, gatewayWith({ status: 'succeeded' }))).toBe('error'))
        expect((await stored(b.id)).payment_status).toBe('pending')

        one.own.when = two.own.when = null
        const { events } = await quietly(async () => expect(await one.poll(b.id, gatewayWith({ status: 'succeeded' }))).toBe('resolved'))
        expect((await attemptsOf(session)).map((t) => t.payment_status)).toEqual(['succeeded', 'succeeded'])
        expect(events).toEqual(['double_payment_on_session'])
      })

      it('recovery from failed cannot be written, then new clicks on both → no new request; then already paid', async () => {
        const session = await openSession()
        const { id } = await attempt({ session_id: session })
        await fail(id)
        const request = vi.fn()
        const paid = gatewayWith({ request, find: async () => ({ result: 'found', externalId: `two-recover-${ts}`, status: 'succeeded' }) })
        const unreachable = gatewayWith({ request, find: async () => Promise.reject(new TypeError('fetch failed')) })
        one.own.when = two.own.when = lostAfterAnswer
        await quietly(async () => {
          expect(await one.click(session, paid)).toEqual({ kind: 'verification_in_progress' })
          expect(await two.click(session, paid)).toEqual({ kind: 'verification_in_progress' })
          one.own.when = two.own.when = null
          expect(await two.click(session, unreachable)).toEqual({ kind: 'verification_in_progress' })
          expect(await stored(id)).toMatchObject({ payment_status: 'failed', external_id: null })
          expect(await two.click(session, paid)).toEqual({ kind: 'already_paid' })
        })
        expect(request).not.toHaveBeenCalled()
        expect(await attemptsOf(session)).toEqual([{ id, payment_status: 'succeeded', external_id: `two-recover-${ts}` }])
        expect(await statusOf(session)).toBe('reussie')
      })

      it('two searches at once: one says "pending" and attaches first, the other says "paid" → recorded, already paid, nothing sent by it', async () => {
        const session = await openSession()
        const { id } = await attempt({ session_id: session })
        await fail(id)
        const externalId = `two-search-${ts}`
        const [searching, attached] = [gate(), gate()]
        const request = vi.fn()
        const paid = gatewayWith({
          request,
          find: async () => {
            searching.open()
            await attached.opened // the other instance writes meanwhile
            return { result: 'found', externalId, status: 'succeeded' }
          },
        })
        // The gateway's ordinary status still lags behind: the search alone is the proof.
        await quietly(async () => {
          const clicking = one.click(session, paid)
          await searching.opened
          const row = { ...(await attemptsOf(session))[0], session_id: session, space_id: spaceId, gateway_credential_id: credentialId, amount: 100, currency: 'XOF' }
          expect(await two.attach(row as never, gatewayWith({ find: async () => ({ result: 'found', externalId, status: 'processing' }) }))).toMatchObject({ recovered: 'processing' })
          expect((await stored(id)).payment_status).toBe('processing')
          attached.open()
          expect(await clicking).toEqual({ kind: 'already_paid' })
        })
        expect(request).not.toHaveBeenCalled()
        expect(await attemptsOf(session)).toEqual([{ id, payment_status: 'succeeded', external_id: externalId }])
        expect(await statusOf(session)).toBe('reussie')
      })

      it.each([
        ['could not be written', lostAfterAnswer],
        ['was written', null],
      ])('LAST polling check: an older "pending" arrives after a "paid" that %s → never expired', async (label, when) => {
        const session = await openSession()
        const tx = await referenced(session, `poll-${when ? 'lost' : 'kept'}`)
        await db.from('transactions').update({ poll_count: 6 }).eq('id', tx.id)
        const slow = slowPending()
        await quietly(async () => {
          const polling = one.poll(tx.id, slow.gateway)
          await slow.asked
          two.own.when = when
          expect((await two.verify(tx.externalId, PAID)).decision).toBe(when ? 'error' : 'status_written')
          two.own.when = null
          slow.release()
          expect(await polling, label).toBe(when ? 'rescheduled' : 'resolved')
          expect((await stored(tx.id)).payment_status).toBe(when ? 'pending' : 'succeeded')
          if (when) expect(await one.poll(tx.id, slow.gateway)).toBe('resolved')
        })
        expect((await stored(tx.id)).payment_status).toBe('succeeded')
        expect(await statusOf(session)).toBe('reussie')
      })

      it.each([
        ['could not be written', lostAfterAnswer],
        ['was written', null],
      ])('NEW CLICK: an older "pending" arrives after a "paid" that %s → already paid, no new request', async (_label, when) => {
        const session = await openSession()
        const tx = await referenced(session, `click-${when ? 'lost' : 'kept'}`)
        const slow = slowPending()
        await quietly(async () => {
          const clicking = one.click(session, slow.gateway)
          await slow.asked
          two.own.when = when
          await two.verify(tx.externalId, PAID)
          two.own.when = null
          slow.release()
          expect(await clicking).toEqual({ kind: 'already_paid' })
        })
        expect(slow.request).not.toHaveBeenCalled()
        expect(await attemptsOf(session)).toEqual([{ id: tx.id, payment_status: 'succeeded', external_id: tx.externalId }])
      })
    })
  })
})
