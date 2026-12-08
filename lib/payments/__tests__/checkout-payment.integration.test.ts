/**
 * Integration test — runs against the real remote Supabase database.
 * Requires NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in .env.local.
 * Run explicitly: npm run test:integration
 *
 * Payment initiation and reopening (openPayment / onWidgetClosed), with a fake
 * gateway injected in place of FedaPay: the database, its triggers and its
 * indexes are real; no request ever leaves for a payment provider.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest'
import { createClient } from '@supabase/supabase-js'

vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }))
import * as Sentry from '@sentry/nextjs'

import {
  openPayment,
  onWidgetClosed,
  AttemptNotRecordedError,
  SessionClosedError,
} from '../checkout-payment'
import { upsertTransaction, writeTransactionStatus } from '../idempotence'
import { verifyAndFetchStatus } from '../verify-transaction'
import type { InitiateParams, NormalizedStatus, PaymentGateway } from '../gateway'
import { DuplicateMerchantReferenceError } from '../gateways/fedapay'
import { FailureReason, TransactionStatus } from '../types'

const SKIP = !process.env.NEXT_PUBLIC_SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY

// Values the fake gateway hands out. The guard tests assert they never leave
// openPayment except where intended (only the public key reaches the browser).
const PAYMENT_TOKEN = 'tok_GUARD_never_leaves_the_request'
const PAYMENT_URL = `https://pay.example.test/${PAYMENT_TOKEN}`
const PUBLIC_KEY = 'pk_test_vendor_public_key'
const PRICE = 100

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

interface FakeGateway {
  gateway: PaymentGateway
  initiateCalls: InitiateParams[]
  statusCalls: string[]
  /** Status the gateway reports on the next GET. */
  status: NormalizedStatus | null
  onInitiate?: (params: InitiateParams) => Promise<void>
  initiateError?: Error
}

let extSeq = 0
function fakeGateway(): FakeGateway {
  const fake: FakeGateway = {
    initiateCalls: [],
    statusCalls: [],
    status: { status: 'processing', money: { amount: PRICE, currency: 'XOF' } },
    gateway: undefined as unknown as PaymentGateway,
  }
  fake.gateway = {
    name: 'fake',
    publicKey: PUBLIC_KEY,
    environment: 'sandbox',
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
      return fake.status
    },
    normalizeFailureReason: () => FailureReason.unknown,
  }
  return fake
}

describe.skipIf(SKIP)('openPayment / onWidgetClosed — real DB, fake gateway', () => {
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

  async function createSession(linkId: string = paymentLinkId): Promise<string> {
    const tag = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    const { data: cust, error: custErr } = await db
      .from('customers').insert({ space_id: spaceId, email: `buyer-${tag}@integration.test`, phone: '+22966000001' }).select('id').single()
    if (custErr) throw custErr
    const { data: sess, error: sessErr } = await db
      .from('checkout_sessions')
      .insert({ payment_link_id: linkId, customer_id: cust.id, expires_at: new Date(Date.now() + 3_600_000).toISOString() })
      .select('id').single()
    if (sessErr) throw sessErr
    sessionIds.push(sess.id)
    return sess.id
  }

  async function rows(sessionId: string): Promise<{ id: string; external_id: string; payment_status: string; failure_reason: string | null }[]> {
    const { data, error } = await db
      .from('transactions')
      .select('id, external_id, payment_status, failure_reason, created_at')
      .eq('session_id', sessionId)
      .order('created_at')
    if (error) throw error
    return data
  }

  async function sessionStatus(sessionId: string): Promise<string> {
    const { data, error } = await db.from('checkout_sessions').select('status').eq('id', sessionId).single()
    if (error) throw error
    return data.status
  }

  async function setSessionStatus(sessionId: string, status: string): Promise<void> {
    const { error } = await db.from('checkout_sessions').update({ status }).eq('id', sessionId)
    if (error) throw error
  }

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
  describe('initiation order', () => {
    it('id generated in memory → gateway called with DB price → row inserted with BOTH identifiers', async () => {
      const sess = await createSession()
      let rowsDuringCall: unknown[] | null = null
      fake.onInitiate = async () => {
        rowsDuringCall = await rows(sess)
      }

      const result = await openPayment(sess, deps())

      expect(fake.initiateCalls).toHaveLength(1)
      const sent = fake.initiateCalls[0]
      expect(sent.transactionId).toMatch(UUID_RE)
      expect(sent.money).toEqual({ amount: PRICE, currency: 'XOF' })
      expect(rowsDuringCall).toEqual([]) // nothing inserted before the gateway answered

      const [row] = await rows(sess)
      expect(row.id).toBe(sent.transactionId) // merchant_reference = our id
      expect(row.external_id).toMatch(/^fake-/)
      expect(row.payment_status).toBe('pending')
      expect(result).toEqual({ kind: 'widget', transactionId: row.external_id, publicKey: PUBLIC_KEY })
    })

    it('reads the price from the payment link when it overrides the offer', async () => {
      const sess = await createSession(await createLink(250))
      await openPayment(sess, deps())
      expect(fake.initiateCalls[0].money).toEqual({ amount: 250, currency: 'XOF' })
    })

    it('widget result carries only the gateway transaction id and the public key — no amount, description or token', async () => {
      const sess = await createSession()
      const result = await openPayment(sess, deps())

      expect(Object.keys(result).sort()).toEqual(['kind', 'publicKey', 'transactionId'])
      const text = JSON.stringify(result)
      for (const leaked of [PAYMENT_TOKEN, PAYMENT_URL, 'Link', 'description', 'amount']) {
        expect(text).not.toContain(leaked)
      }
    })
  })

  // -------------------------------------------------------------------------
  describe('crash between the gateway call and the insert', () => {
    it('session closed meanwhile (trigger 0018) → AttemptNotRecordedError, no row, Sentry carries our id + external_id, never the token', async () => {
      const sess = await createSession()
      fake.onInitiate = async () => setSessionStatus(sess, 'expiree')

      const err = await openPayment(sess, deps()).catch((e: unknown) => e)

      expect(err).toBeInstanceOf(AttemptNotRecordedError)
      expect(await rows(sess)).toEqual([])
      const ourId = fake.initiateCalls[0].transactionId
      expect(Sentry.captureException).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ extra: expect.objectContaining({ transactionId: ourId, externalId: expect.stringMatching(/^fake-/) }) }),
      )
      const out = emitted(err, String(err), (err as Error).message)
      expect(out).not.toContain(PAYMENT_TOKEN)
      expect(out).not.toContain(PAYMENT_URL)
    })
  })

  // -------------------------------------------------------------------------
  describe('duplicate merchant_reference', () => {
    it('gateway answers 400 duplicate → error surfaced, no row, a single gateway call (no retry)', async () => {
      const sess = await createSession()
      fake.initiateError = new DuplicateMerchantReferenceError('FedaPay rejected a merchant_reference already used on this account (HTTP 400)', 400, ['merchant_reference'])

      await expect(openPayment(sess, deps())).rejects.toBeInstanceOf(DuplicateMerchantReferenceError)

      expect(fake.initiateCalls).toHaveLength(1)
      expect(await rows(sess)).toEqual([])
      expect(Sentry.captureException).toHaveBeenCalledWith(
        expect.any(DuplicateMerchantReferenceError),
        expect.objectContaining({ extra: expect.objectContaining({ transactionId: fake.initiateCalls[0].transactionId }) }),
      )
    })
  })

  // -------------------------------------------------------------------------
  describe('double click', () => {
    it('two simultaneous requests → one gateway call, one attempt, both get the same transaction id', async () => {
      const sess = await createSession()

      const [a, b] = await Promise.all([openPayment(sess, deps()), openPayment(sess, deps())])

      expect(fake.initiateCalls).toHaveLength(1)
      expect(await rows(sess)).toHaveLength(1)
      expect(a).toEqual(b)
    })

    it('request racing from another server instance (DB index 0029) → no 2nd row, the winner is reopened, race reported', async () => {
      const sess = await createSession()
      const competitorExt = `competitor-${Date.now()}`
      // Another instance inserts its attempt while ours is at the gateway.
      fake.onInitiate = async () => {
        await upsertTransaction({ session_id: sess, space_id: spaceId, external_id: competitorExt, gateway_credential_id: credentialId, amount: PRICE, currency: 'XOF' })
      }

      const result = await openPayment(sess, deps())

      const all = await rows(sess)
      expect(all.map((r) => r.external_id)).toEqual([competitorExt])
      expect(result).toEqual({ kind: 'widget', transactionId: competitorExt, publicKey: PUBLIC_KEY })
      expect(Sentry.captureMessage).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ extra: expect.objectContaining({ transactionId: fake.initiateCalls[0].transactionId, externalId: expect.stringMatching(/^fake-/) }) }),
      )
    })
  })

  // -------------------------------------------------------------------------
  describe('reopening an existing attempt (authenticated GET first)', () => {
    it('gateway still pending → the SAME transaction id, no new attempt', async () => {
      const sess = await createSession()
      const first = await openPayment(sess, deps())

      const again = await openPayment(sess, deps())

      expect(again).toEqual(first)
      expect(fake.initiateCalls).toHaveLength(1)
      expect(fake.statusCalls).toHaveLength(1)
      expect(await rows(sess)).toHaveLength(1)
    })

    it('gateway approved → "already paid", no widget, attempt succeeded and session reussie', async () => {
      const sess = await createSession()
      await openPayment(sess, deps())
      fake.status = { status: 'succeeded', money: { amount: PRICE, currency: 'XOF' } }

      const again = await openPayment(sess, deps())

      expect(again).toEqual({ kind: 'already_paid' })
      expect(fake.initiateCalls).toHaveLength(1)
      expect((await rows(sess)).map((r) => r.payment_status)).toEqual(['succeeded'])
      expect(await sessionStatus(sess)).toBe('reussie')
    })

    it('gateway failed → new attempt with a NEW merchant_reference', async () => {
      const sess = await createSession()
      const first = await openPayment(sess, deps())
      fake.status = { status: 'failed', money: { amount: PRICE, currency: 'XOF' }, failureReason: FailureReason.insufficient_balance }

      const again = await openPayment(sess, deps())

      expect(fake.initiateCalls).toHaveLength(2)
      expect(fake.initiateCalls[1].transactionId).not.toBe(fake.initiateCalls[0].transactionId)
      const all = await rows(sess)
      expect(all.map((r) => [r.payment_status, r.failure_reason])).toEqual([['failed', 'insufficient_balance'], ['pending', null]])
      expect(again).not.toEqual(first)
      expect(again).toEqual({ kind: 'widget', transactionId: all[1].external_id, publicKey: PUBLIC_KEY })
    })

    it('attempt expired on our side + gateway expired (reported failed) → new attempt with a new merchant_reference', async () => {
      const sess = await createSession()
      await openPayment(sess, deps())
      const [row] = await rows(sess)
      await writeTransactionStatus(row.id, TransactionStatus.pending, 'start_processing')
      await writeTransactionStatus(row.id, TransactionStatus.processing, 'expire')
      fake.status = { status: 'failed', money: { amount: PRICE, currency: 'XOF' }, failureReason: FailureReason.operator_timeout }

      await openPayment(sess, deps())

      expect(fake.initiateCalls).toHaveLength(2)
      expect(fake.initiateCalls[1].transactionId).not.toBe(fake.initiateCalls[0].transactionId)
      expect((await rows(sess)).map((r) => r.payment_status)).toEqual(['failed', 'pending'])
    })

    it('session already reussie → "already paid" without any gateway call', async () => {
      const sess = await createSession()
      await setSessionStatus(sess, 'reussie')
      expect(await openPayment(sess, deps())).toEqual({ kind: 'already_paid' })
      expect(fake.initiateCalls.length + fake.statusCalls.length).toBe(0)
    })

    it('session expiree → SessionClosedError, no gateway call', async () => {
      const sess = await createSession()
      await setSessionStatus(sess, 'expiree')
      await expect(openPayment(sess, deps())).rejects.toBeInstanceOf(SessionClosedError)
      expect(fake.initiateCalls.length + fake.statusCalls.length).toBe(0)
    })
  })

  // -------------------------------------------------------------------------
  describe('widget closed', () => {
    it('gateway still pending → one verification GET, status unchanged, session never abandonnee', async () => {
      const sess = await createSession()
      await openPayment(sess, deps())
      await openPayment(sess, deps()) // reopen: the GET moves pending → processing
      const before = (await rows(sess)).map((r) => r.payment_status)
      fake.statusCalls = []

      await onWidgetClosed(sess, deps())

      expect(fake.statusCalls).toHaveLength(1)
      expect((await rows(sess)).map((r) => r.payment_status)).toEqual(before)
      expect(before).toEqual(['processing'])
      expect(await sessionStatus(sess)).toBe('ouverte')
    })

    it('gateway reports approved → the server records it on its own (succeeded, session reussie)', async () => {
      const sess = await createSession()
      await openPayment(sess, deps())
      fake.status = { status: 'succeeded', money: { amount: PRICE, currency: 'XOF' } }

      await onWidgetClosed(sess, deps())

      expect((await rows(sess)).map((r) => r.payment_status)).toEqual(['succeeded'])
      expect(await sessionStatus(sess)).toBe('reussie')
    })

    it('no attempt yet → nothing happens, no gateway call', async () => {
      const sess = await createSession()
      await onWidgetClosed(sess, deps())
      expect(fake.statusCalls).toHaveLength(0)
      expect(await sessionStatus(sess)).toBe('ouverte')
    })
  })

  // -------------------------------------------------------------------------
  describe('late payment on a closed attempt', () => {
    it('expired attempt then paid → recorded as succeeded AND reported (Sentry + structured log, our id + external_id)', async () => {
      const sess = await createSession()
      await openPayment(sess, deps())
      const [row] = await rows(sess)
      await writeTransactionStatus(row.id, TransactionStatus.pending, 'start_processing')
      await writeTransactionStatus(row.id, TransactionStatus.processing, 'expire')
      const paid = { getTransactionStatus: async () => ({ status: 'succeeded' as const }) }

      const result = await verifyAndFetchStatus(row.external_id, paid, 0)

      expect(result?.newStatus).toBe('succeeded')
      expect((await rows(sess))[0].payment_status).toBe('succeeded')
      expect(Sentry.captureMessage).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ level: 'warning', extra: { transactionId: row.id, externalId: row.external_id, status: 'succeeded' } }),
      )
      const logged = consoleSpies.flatMap((s) => s.mock.calls.map((c) => String(c[0])))
      expect(logged.filter((l) => l.startsWith('{')).map((l) => JSON.parse(l))).toContainEqual({
        event: 'payment_on_closed_attempt',
        transactionId: row.id,
        externalId: row.external_id,
        status: 'succeeded',
      })
    })
  })

  // -------------------------------------------------------------------------
  describe('guard: no token or key leaves the code', () => {
    it('happy path + reopen + close: token and payment URL appear nowhere in results, Sentry or console', async () => {
      const sess = await createSession()
      const results = [await openPayment(sess, deps()), await openPayment(sess, deps())]
      await onWidgetClosed(sess, deps())

      const out = emitted(results)
      expect(out).not.toContain(PAYMENT_TOKEN)
      expect(out).not.toContain(PAYMENT_URL)
    })
  })
})
