/**
 * Integration test — runs against the real remote Supabase database.
 * Requires NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in .env.local.
 * Run explicitly: npm run test:integration
 *
 * Reopening an attempt (reopenPayment), starting a new one (startNewAttempt)
 * and the widget-closed trigger (onWidgetClosed), with a fake gateway injected
 * in place of FedaPay: the database, its triggers and its indexes are real; no
 * request ever leaves for a payment provider.
 */
import { randomUUID } from 'node:crypto'
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest'
import { createClient } from '@supabase/supabase-js'

vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }))
import * as Sentry from '@sentry/nextjs'

import {
  reopenPayment,
  startNewAttempt,
  onWidgetClosed,
  AttemptNotRecordedError,
  SessionClosedError,
  InitiationRejectedError,
} from '../checkout-payment'
import { upsertTransaction, writeTransactionStatus } from '../idempotence'
import { verifyAndFetchStatus } from '../verify-transaction'
import type { InitiateParams, NormalizedStatus, PaymentGateway } from '../gateway'
import { DuplicateMerchantReferenceError } from '../gateways/fedapay'
import { FailureReason, TransactionStatus } from '../types'

const SKIP = !process.env.NEXT_PUBLIC_SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY

// Values the fake gateway hands out. The guard tests assert they never leave
// the payment code except where intended (only the public key and the
// environment reach the browser).
const PAYMENT_TOKEN = 'tok_GUARD_never_leaves_the_request'
const PAYMENT_URL = `https://pay.example.test/${PAYMENT_TOKEN}`
const PUBLIC_KEY = 'pk_test_vendor_public_key'
const PRICE = 100
const MONEY = { amount: PRICE, currency: 'XOF' }

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

interface FakeGateway {
  gateway: PaymentGateway
  initiateCalls: InitiateParams[]
  statusCalls: string[]
  /** Status the gateway reports on a GET, per external id (default: still pending). */
  statusOf: (externalId: string) => NormalizedStatus | null
  onInitiate?: (params: InitiateParams) => Promise<void>
  initiateError?: Error
}

const PENDING: NormalizedStatus = { status: 'processing', money: MONEY }
const APPROVED: NormalizedStatus = { status: 'succeeded', money: MONEY }
const failed = (failureReason: FailureReason): NormalizedStatus => ({ status: 'failed', money: MONEY, failureReason })

let extSeq = 0
function fakeGateway(): FakeGateway {
  const fake: FakeGateway = {
    initiateCalls: [],
    statusCalls: [],
    statusOf: () => PENDING,
    gateway: undefined as unknown as PaymentGateway,
  }
  fake.gateway = {
    name: 'fake',
    publicKey: PUBLIC_KEY,
    captureDirect: async () => {
      throw new Error('direct capture is never called in this test')
    },
    async initiatePayment(params) {
      fake.initiateCalls.push(params)
      // Let a concurrent caller reach the same point before this one returns.
      await new Promise((r) => setTimeout(r, 50))
      if (fake.onInitiate) await fake.onInitiate(params)
      if (fake.initiateError) throw fake.initiateError
      return { externalId: `fake-${Date.now()}-${++extSeq}`, paymentUrl: PAYMENT_URL, paymentToken: PAYMENT_TOKEN }
    },
    async getTransactionStatus(externalId) {
      fake.statusCalls.push(externalId)
      return fake.statusOf(externalId)
    },
    normalizeFailureReason: () => FailureReason.unknown,
  }
  return fake
}

describe.skipIf(SKIP)('reopenPayment / startNewAttempt / onWidgetClosed — real DB, fake gateway', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let db: any
  let userId: string
  let spaceId: string
  let gatewayCode: string
  let credentialId: string
  let offerId: string
  let paymentLinkId: string
  const linkIds: string[] = []
  const sessionIds: string[] = []
  let fake: FakeGateway
  const deps = () => ({ loadGateway: async () => fake.gateway })

  beforeAll(async () => {
    db = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, {
      auth: { autoRefreshToken: false, persistSession: false },
    })
    const ts = Date.now()
    gatewayCode = `test_gw_cp_${ts}`
    const { error: gwErr } = await db.from('gateways').insert({ code: gatewayCode, name: 'Integration Test Gateway (checkout)' })
    if (gwErr) throw gwErr
    // What the gateway can do (0040): required before any method strategy.
    const { error: gsErr } = await db.from('gateway_strategies').insert([
      { gateway_code: gatewayCode, strategy: 'direct', initiation_mode: 'create_then_capture' },
      { gateway_code: gatewayCode, strategy: 'widget', initiation_mode: 'create_then_capture' },
    ])
    if (gsErr) throw gsErr

    const { data: authData, error: authErr } = await db.auth.admin.createUser({
      email: `test-cp-${ts}@siopay-integration.test`,
      password: 'unused-test-password',
      email_confirm: true,
    })
    if (authErr) throw authErr
    userId = authData.user.id

    const { data: acct, error: acctErr } = await db
      .from('accounts').insert({ user_id: userId, currency_zone: 'XOF', display_currency: 'XOF' }).select('id').single()
    if (acctErr) throw acctErr
    const { data: sp, error: spErr } = await db
      .from('spaces').insert({ account_id: acct.id, name: 'Integration Test Space (checkout)', slug: `it-cp-space-${ts}` }).select('id').single()
    if (spErr) throw spErr
    spaceId = sp.id

    const { data: cred, error: credErr } = await db
      .from('gateway_credentials')
      .insert({ space_id: spaceId, gateway: gatewayCode, credentials_encrypted: Buffer.from('fake'), currency: 'XOF', is_default: true })
      .select('id').single()
    if (credErr) throw credErr
    credentialId = cred.id

    const { data: off, error: offErr } = await db
      .from('offers')
      .insert({
        space_id: spaceId,
        title: 'Integration Test Offer (checkout)',
        delivery_config: { type: 'manual' },
        base_price_amount: PRICE,
        base_price_currency: 'XOF',
        payment_mode: 'unique',
      })
      .select('id').single()
    if (offErr) throw offErr
    offerId = off.id
    paymentLinkId = await createLink(null)
  })

  afterAll(async () => {
    if (!db) return
    if (credentialId) await db.from('transactions').delete().eq('gateway_credential_id', credentialId)
    if (sessionIds.length) await db.from('checkout_sessions').delete().in('id', sessionIds)
    if (linkIds.length) await db.from('payment_links').delete().in('id', linkIds)
    if (userId) await db.auth.admin.deleteUser(userId)
    if (gatewayCode) await db.from('gateways').delete().eq('code', gatewayCode)
  })

  let consoleSpies: ReturnType<typeof vi.spyOn>[] = []
  beforeEach(() => {
    vi.mocked(Sentry.captureException).mockClear()
    vi.mocked(Sentry.captureMessage).mockClear()
    fake = fakeGateway()
    consoleSpies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m))
  })
  afterEach(() => consoleSpies.forEach((s) => s.mockRestore()))

  async function createLink(price: number | null): Promise<string> {
    const { data, error } = await db
      .from('payment_links')
      .insert({
        offer_id: offerId,
        space_id: spaceId,
        title: `Link ${price ?? 'offer price'}`,
        slug: `it-cp-link-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        base_price_amount: price,
        payment_mode: price === null ? null : 'unique',
      })
      .select('id').single()
    if (error) throw error
    linkIds.push(data.id)
    return data.id
  }

  async function createSession(opts: { linkId?: string; expiresInMs?: number } = {}): Promise<string> {
    const tag = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    const { data: cust, error: custErr } = await db
      .from('customers').insert({ space_id: spaceId, email: `buyer-${tag}@integration.test`, phone: '+22966000001' }).select('id').single()
    if (custErr) throw custErr
    const { data: sess, error: sessErr } = await db
      .from('checkout_sessions')
      .insert({
        payment_link_id: opts.linkId ?? paymentLinkId,
        customer_id: cust.id,
        expires_at: new Date(Date.now() + (opts.expiresInMs ?? 3_600_000)).toISOString(),
      })
      .select('id').single()
    if (sessErr) throw sessErr
    sessionIds.push(sess.id)
    return sess.id
  }

  interface Row { id: string; external_id: string; payment_status: string; failure_reason: string | null; attempt_key: string | null }
  async function rows(sessionId: string): Promise<Row[]> {
    const { data, error } = await db
      .from('transactions')
      .select('id, external_id, payment_status, failure_reason, attempt_key, created_at')
      .eq('session_id', sessionId)
      .order('created_at')
    if (error) throw error
    return data
  }

  async function readSession(sessionId: string): Promise<{ status: string; closed_at: string | null }> {
    const { data, error } = await db.from('checkout_sessions').select('status, closed_at').eq('id', sessionId).single()
    if (error) throw error
    return data
  }

  async function setSessionStatus(sessionId: string, status: string): Promise<void> {
    const { error } = await db.from('checkout_sessions').update({ status }).eq('id', sessionId)
    if (error) throw error
  }

  async function expireAttempt(row: Row): Promise<void> {
    await writeTransactionStatus(row.id, row.payment_status as TransactionStatus, 'start_processing')
    await writeTransactionStatus(row.id, TransactionStatus.processing, 'expire')
  }

  const succeeds = { getTransactionStatus: async () => ({ status: 'succeeded' as const }) }

  /** Everything that left the code: Sentry payloads, console output, plus extras. */
  function emitted(...extra: unknown[]): string {
    return JSON.stringify([
      vi.mocked(Sentry.captureException).mock.calls.map(([e, ctx]) => [String(e), (e as Error)?.message, ctx]),
      vi.mocked(Sentry.captureMessage).mock.calls,
      consoleSpies.map((s) => s.mock.calls),
      ...extra,
    ])
  }

  // -------------------------------------------------------------------------
  describe('new attempt: initiation order', () => {
    it('id generated in memory → gateway called with DB price → row inserted with BOTH identifiers and the attempt_key', async () => {
      const sess = await createSession()
      const key = randomUUID()
      let rowsDuringCall: unknown[] | null = null
      fake.onInitiate = async () => {
        rowsDuringCall = await rows(sess)
      }

      const result = await startNewAttempt(sess, key, deps())

      expect(fake.initiateCalls).toHaveLength(1)
      const sent = fake.initiateCalls[0]
      expect(sent.transactionId).toMatch(UUID_RE)
      expect(sent.money).toEqual(MONEY)
      expect(rowsDuringCall).toEqual([]) // nothing inserted before the gateway answered

      const [row] = await rows(sess)
      expect(row.id).toBe(sent.transactionId) // merchant_reference = our id
      expect(row.external_id).toMatch(/^fake-/)
      expect(row.attempt_key).toBe(key)
      expect(row.payment_status).toBe('pending')
      expect(result).toEqual({ kind: 'widget', gatewayTransactionId: row.external_id, publicKey: PUBLIC_KEY, environment: 'live' })
    })

    it('reads the price from the payment link when it overrides the offer', async () => {
      const sess = await createSession({ linkId: await createLink(250) })
      await startNewAttempt(sess, randomUUID(), deps())
      expect(fake.initiateCalls[0].money).toEqual({ amount: 250, currency: 'XOF' })
    })

    it('widget result: transaction id, public key and environment — no amount, description or token', async () => {
      const sess = await createSession()
      const result = await startNewAttempt(sess, randomUUID(), deps())

      expect(Object.keys(result).sort()).toEqual(['environment', 'gatewayTransactionId', 'kind', 'publicKey'])
      const text = JSON.stringify(result)
      for (const leaked of [PAYMENT_TOKEN, PAYMENT_URL, 'Link', 'description', 'amount']) {
        expect(text).not.toContain(leaked)
      }
    })
  })

  // -------------------------------------------------------------------------
  describe('new attempt: failures around the gateway call', () => {
    it('session closed meanwhile (trigger 0018) → AttemptNotRecordedError, no row, Sentry carries our id + external_id, never the token', async () => {
      const sess = await createSession()
      fake.onInitiate = async () => setSessionStatus(sess, 'expiree')

      const err = await startNewAttempt(sess, randomUUID(), deps()).catch((e: unknown) => e)

      expect(err).toBeInstanceOf(AttemptNotRecordedError)
      expect(await rows(sess)).toEqual([])
      expect(Sentry.captureException).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          extra: expect.objectContaining({ transactionId: fake.initiateCalls[0].transactionId, externalId: expect.stringMatching(/^fake-/) }),
        }),
      )
      const out = emitted(err, String(err), (err as Error).message)
      expect(out).not.toContain(PAYMENT_TOKEN)
      expect(out).not.toContain(PAYMENT_URL)
    })

    it('gateway answers 400 duplicate merchant_reference → error surfaced, no row, a single gateway call (no retry)', async () => {
      const sess = await createSession()
      fake.initiateError = new DuplicateMerchantReferenceError('FedaPay rejected a merchant_reference already used on this account (HTTP 400)', 400, ['merchant_reference'])

      // A clear creation refusal (4xx) → InitiationRejectedError, the classified
      // gateway error kept as its cause; the next attempt gets a NEW reference.
      const err = (await startNewAttempt(sess, randomUUID(), deps()).catch((e: unknown) => e)) as InitiationRejectedError
      expect(err).toBeInstanceOf(InitiationRejectedError)
      expect(err.cause).toBeInstanceOf(DuplicateMerchantReferenceError)

      expect(fake.initiateCalls).toHaveLength(1)
      expect(await rows(sess)).toEqual([])
      expect(Sentry.captureException).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'DuplicateMerchantReferenceError' }),
        expect.objectContaining({ extra: expect.objectContaining({ transactionId: fake.initiateCalls[0].transactionId }) }),
      )
    })
  })

  // -------------------------------------------------------------------------
  describe('several attempts per session', () => {
    it('new attempt while the previous one is still pending (other method) → allowed, previous one checked by GET, 2 attempts', async () => {
      const sess = await createSession()
      await startNewAttempt(sess, randomUUID(), deps())
      const [first] = await rows(sess)

      const second = await startNewAttempt(sess, randomUUID(), deps())

      expect(fake.statusCalls).toEqual([first.external_id])
      expect(fake.initiateCalls).toHaveLength(2)
      expect(fake.initiateCalls[1].transactionId).not.toBe(fake.initiateCalls[0].transactionId)
      const all = await rows(sess)
      expect(all).toHaveLength(2)
      expect(second).toMatchObject({ kind: 'widget', gatewayTransactionId: all[1].external_id })
    })

    it('new attempt while the previous one turns out approved → no creation, "already paid", session reussie', async () => {
      const sess = await createSession()
      await startNewAttempt(sess, randomUUID(), deps())
      fake.statusOf = () => APPROVED

      const result = await startNewAttempt(sess, randomUUID(), deps())

      expect(result).toEqual({ kind: 'already_paid' })
      expect(fake.initiateCalls).toHaveLength(1)
      expect((await rows(sess)).map((r) => r.payment_status)).toEqual(['succeeded'])
      expect((await readSession(sess)).status).toBe('reussie')
    })

    it('real retry: attempt 1 failed → session stays ouverte → attempt 2 succeeded → 2 transactions, 1 session reussie', async () => {
      const sess = await createSession()
      await startNewAttempt(sess, randomUUID(), deps())
      fake.statusOf = () => failed(FailureReason.insufficient_balance)

      await startNewAttempt(sess, randomUUID(), deps())
      expect((await readSession(sess)).status).toBe('ouverte')
      const [, second] = await rows(sess)
      await verifyAndFetchStatus(second.external_id, succeeds, 0)

      expect((await rows(sess)).map((r) => [r.payment_status, r.failure_reason])).toEqual([
        ['failed', 'insufficient_balance'],
        ['succeeded', null],
      ])
      expect((await readSession(sess)).status).toBe('reussie')
    })

    // A previous attempt that cannot be verified never blocks a new one: the
    // new attempt is created and the old one is reported (ids only).
    it.each([
      ['amount differs at the gateway (getTransactionStatus → null)', 'unverifiable', (): NormalizedStatus | null => null],
      ['unknown gateway status (getTransactionStatus → null)', 'unverifiable', (): NormalizedStatus | null => null],
      ['gateway unreachable on GET (throws)', 'unreachable', (): NormalizedStatus | null => { throw new TypeError('fetch failed') }],
    ] as const)('previous attempt %s → new attempt created, previous one reported', async (_label, reason, statusOf) => {
      const sess = await createSession()
      await startNewAttempt(sess, randomUUID(), deps())
      const [previous] = await rows(sess)
      fake.statusOf = statusOf as FakeGateway['statusOf']

      const result = await startNewAttempt(sess, randomUUID(), deps())

      expect(fake.initiateCalls).toHaveLength(2)
      const all = await rows(sess)
      expect(all).toHaveLength(2)
      expect(all[0].payment_status).toBe(previous.payment_status) // left untouched
      expect(result).toEqual({ kind: 'widget', gatewayTransactionId: all[1].external_id, publicKey: PUBLIC_KEY, environment: 'live' })
      const fields = { reason, sessionId: sess, transactionId: previous.id, externalId: previous.external_id }
      expect(Sentry.captureMessage).toHaveBeenCalledWith(expect.any(String), { level: 'warning', extra: fields })
      const logged = consoleSpies.flatMap((s) => s.mock.calls.map((c) => String(c[0]))).filter((l) => l.startsWith('{'))
      expect(logged.map((l) => JSON.parse(l))).toContainEqual({ event: 'unverifiable_previous_attempt', ...fields })
      expect(emitted()).not.toContain('fetch failed') // ids and reason only
    })

    it('two different attempt_keys at the same time → two legitimate attempts', async () => {
      const sess = await createSession()

      const [a, b] = await Promise.all([startNewAttempt(sess, randomUUID(), deps()), startNewAttempt(sess, randomUUID(), deps())])

      expect(fake.initiateCalls).toHaveLength(2)
      expect(await rows(sess)).toHaveLength(2)
      expect(a).not.toEqual(b)
    })
  })

  // -------------------------------------------------------------------------
  describe('double click: same attempt_key', () => {
    it('same instance, simultaneous → one gateway call, one row, same answer', async () => {
      const sess = await createSession()
      const key = randomUUID()

      const [a, b] = await Promise.all([startNewAttempt(sess, key, deps()), startNewAttempt(sess, key, deps())])

      expect(fake.initiateCalls).toHaveLength(1)
      expect(await rows(sess)).toHaveLength(1)
      expect(a).toEqual(b)
    })

    it('same click sent again later → the same attempt is returned, nothing created, no GET', async () => {
      const sess = await createSession()
      const key = randomUUID()
      const first = await startNewAttempt(sess, key, deps())

      const again = await startNewAttempt(sess, key, deps())

      expect(again).toEqual(first)
      expect(fake.initiateCalls).toHaveLength(1)
      expect(fake.statusCalls).toHaveLength(0)
    })

    it('two server instances (real DB, index 0030) → one row, the loser returns the winner and reports its orphan gateway transaction', async () => {
      const sess = await createSession()
      const key = randomUUID()
      const winnerExt = `winner-${Date.now()}`
      // The other instance inserts its attempt for the same click while ours is at the gateway.
      fake.onInitiate = async () => {
        await upsertTransaction({ session_id: sess, space_id: spaceId, external_id: winnerExt, gateway_credential_id: credentialId, amount: PRICE, currency: 'XOF', attempt_key: key })
      }

      const result = await startNewAttempt(sess, key, deps())

      expect((await rows(sess)).map((r) => r.external_id)).toEqual([winnerExt])
      expect(result).toEqual({ kind: 'widget', gatewayTransactionId: winnerExt, publicKey: PUBLIC_KEY, environment: 'live' })
      expect(Sentry.captureMessage).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          extra: expect.objectContaining({ transactionId: fake.initiateCalls[0].transactionId, externalId: expect.stringMatching(/^fake-/), sessionId: sess }),
        }),
      )
    })
  })

  // -------------------------------------------------------------------------
  describe('reopen (never creates an attempt)', () => {
    it('gateway still pending → the SAME transaction id', async () => {
      const sess = await createSession()
      const first = await startNewAttempt(sess, randomUUID(), deps())

      const again = await reopenPayment(sess, deps())

      expect(again).toEqual(first)
      expect(fake.initiateCalls).toHaveLength(1)
      expect(fake.statusCalls).toHaveLength(1)
    })

    it('gateway approved → "already paid", attempt succeeded, session reussie', async () => {
      const sess = await createSession()
      await startNewAttempt(sess, randomUUID(), deps())
      fake.statusOf = () => APPROVED

      expect(await reopenPayment(sess, deps())).toEqual({ kind: 'already_paid' })
      expect((await rows(sess)).map((r) => r.payment_status)).toEqual(['succeeded'])
      expect((await readSession(sess)).status).toBe('reussie')
    })

    it('gateway reports failed/expired → refused, "new attempt required", nothing created', async () => {
      const sess = await createSession()
      await startNewAttempt(sess, randomUUID(), deps())
      fake.statusOf = () => failed(FailureReason.operator_timeout)

      // Decision of 22 Dec: the normalised cause travels with the answer.
      expect(await reopenPayment(sess, deps())).toEqual({ kind: 'new_attempt_required', failureReason: 'operator_timeout' })
      expect(fake.initiateCalls).toHaveLength(1)
      expect((await rows(sess)).map((r) => r.payment_status)).toEqual(['failed'])
    })

    it.each(['failed', 'expired'])('attempt already %s on our side → refused without any outbound call, nothing created', async (status) => {
      const sess = await createSession()
      await startNewAttempt(sess, randomUUID(), deps())
      const [row] = await rows(sess)
      if (status === 'failed') {
        await writeTransactionStatus(row.id, TransactionStatus.pending, 'payment_failed', { failureReason: FailureReason.insufficient_balance })
      } else {
        await expireAttempt(row)
      }
      fake.statusCalls = []

      // A failed attempt carries its stored cause (decision of 22 Dec); an expired one has none.
      expect(await reopenPayment(sess, deps())).toEqual(
        status === 'failed' ? { kind: 'new_attempt_required', failureReason: 'insufficient_balance' } : { kind: 'new_attempt_required' },
      )
      expect(fake.statusCalls).toHaveLength(0)
      expect(fake.initiateCalls).toHaveLength(1)
      expect(await rows(sess)).toHaveLength(1)
    })

    it('no attempt yet → "new attempt required", no gateway call', async () => {
      const sess = await createSession()
      expect(await reopenPayment(sess, deps())).toEqual({ kind: 'new_attempt_required' })
      expect(fake.initiateCalls.length + fake.statusCalls.length).toBe(0)
    })
  })

  // -------------------------------------------------------------------------
  describe('session state gates both actions', () => {
    it('session reussie → "already paid" without any gateway call', async () => {
      const sess = await createSession()
      await setSessionStatus(sess, 'reussie')
      expect(await startNewAttempt(sess, randomUUID(), deps())).toEqual({ kind: 'already_paid' })
      expect(await reopenPayment(sess, deps())).toEqual({ kind: 'already_paid' })
      expect(fake.initiateCalls.length + fake.statusCalls.length).toBe(0)
    })

    it('session expiree → SessionClosedError, no gateway call', async () => {
      const sess = await createSession()
      await setSessionStatus(sess, 'expiree')
      await expect(startNewAttempt(sess, randomUUID(), deps())).rejects.toBeInstanceOf(SessionClosedError)
      await expect(reopenPayment(sess, deps())).rejects.toBeInstanceOf(SessionClosedError)
      expect(fake.initiateCalls.length + fake.statusCalls.length).toBe(0)
    })

    it('session still ouverte but past its expires_at → no new attempt', async () => {
      const sess = await createSession({ expiresInMs: -60_000 })
      await expect(startNewAttempt(sess, randomUUID(), deps())).rejects.toBeInstanceOf(SessionClosedError)
      expect(fake.initiateCalls).toHaveLength(0)
    })
  })

  // -------------------------------------------------------------------------
  describe('widget closed', () => {
    it('gateway still pending → one verification GET, status unchanged, session never abandonnee', async () => {
      const sess = await createSession()
      await startNewAttempt(sess, randomUUID(), deps())
      await reopenPayment(sess, deps()) // the GET moves pending → processing
      const before = (await rows(sess)).map((r) => r.payment_status)
      fake.statusCalls = []

      await onWidgetClosed(sess, deps())

      expect(fake.statusCalls).toHaveLength(1)
      expect(before).toEqual(['processing'])
      expect((await rows(sess)).map((r) => r.payment_status)).toEqual(before)
      expect((await readSession(sess)).status).toBe('ouverte')
    })

    it('gateway reports approved → the server records it on its own (succeeded, session reussie)', async () => {
      const sess = await createSession()
      await startNewAttempt(sess, randomUUID(), deps())
      fake.statusOf = () => APPROVED

      await onWidgetClosed(sess, deps())

      expect((await rows(sess)).map((r) => r.payment_status)).toEqual(['succeeded'])
      expect((await readSession(sess)).status).toBe('reussie')
    })

    it('no attempt yet → nothing happens, no gateway call', async () => {
      const sess = await createSession()
      await onWidgetClosed(sess, deps())
      expect(fake.statusCalls).toHaveLength(0)
      expect((await readSession(sess)).status).toBe('ouverte')
    })
  })

  // -------------------------------------------------------------------------
  describe('double success and late payment (detected and reported, never prevented)', () => {
    it('two attempts of one session both succeed → both recorded, session reussie ONCE, second reported with every id', async () => {
      const sess = await createSession()
      await startNewAttempt(sess, randomUUID(), deps())
      await startNewAttempt(sess, randomUUID(), deps())
      const [a, b] = await rows(sess)

      await verifyAndFetchStatus(a.external_id, succeeds, 0)
      const afterFirst = await readSession(sess)
      await verifyAndFetchStatus(b.external_id, succeeds, 0)
      const afterSecond = await readSession(sess)

      expect((await rows(sess)).map((r) => r.payment_status)).toEqual(['succeeded', 'succeeded'])
      expect(afterFirst.status).toBe('reussie')
      // A second session update would have re-stamped closed_at (trigger 0017).
      expect(afterSecond).toEqual(afterFirst)
      const fields = { sessionId: sess, transactionIds: [a.id, b.id], externalIds: [a.external_id, b.external_id] }
      expect(Sentry.captureMessage).toHaveBeenCalledWith(expect.any(String), { level: 'warning', extra: fields })
      const logged = consoleSpies.flatMap((s) => s.mock.calls.map((c) => String(c[0]))).filter((l) => l.startsWith('{'))
      expect(logged.map((l) => JSON.parse(l))).toContainEqual({ event: 'double_payment_on_session', ...fields })
    })

    it('expired attempt then paid → recorded as succeeded AND reported (Sentry + structured log, our id + external_id)', async () => {
      const sess = await createSession()
      await startNewAttempt(sess, randomUUID(), deps())
      const [row] = await rows(sess)
      await expireAttempt(row)

      const result = await verifyAndFetchStatus(row.external_id, succeeds, 0)

      expect(result?.newStatus).toBe('succeeded')
      expect((await rows(sess))[0].payment_status).toBe('succeeded')
      expect(Sentry.captureMessage).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ level: 'warning', extra: { transactionId: row.id, externalId: row.external_id, status: 'succeeded' } }),
      )
      const logged = consoleSpies.flatMap((s) => s.mock.calls.map((c) => String(c[0]))).filter((l) => l.startsWith('{'))
      expect(logged.map((l) => JSON.parse(l))).toContainEqual({
        event: 'payment_on_closed_attempt',
        transactionId: row.id,
        externalId: row.external_id,
        status: 'succeeded',
      })
    })
  })

  // -------------------------------------------------------------------------
  describe('guard: no token or key leaves the code', () => {
    it('new attempt + reopen + 2nd attempt + close: token and payment URL appear nowhere in results, Sentry or console', async () => {
      const sess = await createSession()
      const results = [
        await startNewAttempt(sess, randomUUID(), deps()),
        await reopenPayment(sess, deps()),
        await startNewAttempt(sess, randomUUID(), deps()),
      ]
      await onWidgetClosed(sess, deps())

      const out = emitted(results)
      expect(out).not.toContain(PAYMENT_TOKEN)
      expect(out).not.toContain(PAYMENT_URL)
    })
  })
})
