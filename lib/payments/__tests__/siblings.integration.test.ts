/**
 * Integration test — runs against a Supabase PREVIEW BRANCH only (.env.test.local;
 * test/integration-setup.ts refuses production). Run: npm run test:integration
 *
 * Sibling attempts of a paid session (decision of 31 Dec, replaces 21-22 Dec):
 * once one attempt succeeds, the check of the others is made due at once, and
 * polling expires each one just AFTER a GET that still says pending; one found
 * paid is recorded and the double payment reported; a late webhook still resolves an expired sibling
 * (succeeded = double payment, recorded and reported). Simulated gateway.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest'
import { createClient } from '@supabase/supabase-js'

vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }))
import * as Sentry from '@sentry/nextjs'

import { pollAttempt } from '../polling'
import { upsertTransaction, writeTransactionStatus } from '../idempotence'
import { verifyAndFetchStatus, type GatewayStatus } from '../verify-transaction'
import type { NormalizedStatus, PaymentGateway } from '../gateway'
import { FailureReason, TransactionStatus } from '../types'

const SKIP = !process.env.NEXT_PUBLIC_SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY
const MONEY = { amount: 100, currency: 'XOF' }
const SUCCEEDED: GatewayStatus = { status: 'succeeded' }
const FAILED: GatewayStatus = { status: 'failed', failureReason: FailureReason.insufficient_balance }

describe.skipIf(SKIP)('sibling attempts of a paid session — real DB, simulated gateway', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let db: any
  let userId: string
  let spaceId: string
  let gatewayCode: string
  let credentialId: string
  let paymentLinkId: string
  const sessionIds: string[] = []

  /** Provider that answers `status` and records every outbound call. */
  let calls: string[]
  const provider = (status: GatewayStatus | null, gate?: Promise<void>) => ({
    getTransactionStatus: async (externalId: string) => {
      calls.push(externalId)
      if (gate) await gate
      return status
    },
  })
  /** A gate opened by hand: lets a GET stay "in flight" while something else happens. */
  function gate() {
    let open!: () => void
    const promise = new Promise<void>((r) => (open = r))
    return { promise, open }
  }

  beforeAll(async () => {
    db = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, {
      auth: { autoRefreshToken: false, persistSession: false },
    })
    const ts = Date.now()
    gatewayCode = `test_gw_sib_${ts}`
    const { error: gwErr } = await db.from('gateways').insert({ code: gatewayCode, name: 'Integration Test Gateway (siblings)' })
    if (gwErr) throw gwErr
    // What the gateway can do (0040): required before any method strategy.
    const { error: gsErr } = await db.from('gateway_strategies').insert([
      { gateway_code: gatewayCode, strategy: 'direct', initiation_mode: 'create_then_capture' },
      { gateway_code: gatewayCode, strategy: 'widget', initiation_mode: 'create_then_capture' },
    ])
    if (gsErr) throw gsErr
    const { data: authData, error: authErr } = await db.auth.admin.createUser({
      email: `test-sib-${ts}@siopay-integration.test`,
      password: 'unused-test-password',
      email_confirm: true,
    })
    if (authErr) throw authErr
    userId = authData.user.id
    const { data: acct, error: acctErr } = await db.from('accounts').insert({ user_id: userId, currency_zone: 'XOF', display_currency: 'XOF' }).select('id').single()
    if (acctErr) throw acctErr
    const { data: sp, error: spErr } = await db.from('spaces').insert({ account_id: acct.id, name: 'Space (siblings)', slug: `it-sib-space-${ts}` }).select('id').single()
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
      .insert({ space_id: spaceId, title: 'Offer (siblings)', delivery_config: { type: 'manual' }, base_price_amount: 100, base_price_currency: 'XOF', payment_mode: 'unique' })
      .select('id').single()
    if (offErr) throw offErr
    const { data: pl, error: plErr } = await db.from('payment_links').insert({ offer_id: off.id, space_id: spaceId, title: 'Link (siblings)', slug: `it-sib-link-${ts}` }).select('id').single()
    if (plErr) throw plErr
    paymentLinkId = pl.id
  })

  afterAll(async () => {
    if (!db) return
    if (credentialId) await db.from('transactions').delete().eq('gateway_credential_id', credentialId)
    if (sessionIds.length) await db.from('checkout_sessions').delete().in('id', sessionIds)
    if (paymentLinkId) await db.from('payment_links').delete().eq('id', paymentLinkId)
    if (userId) await db.auth.admin.deleteUser(userId)
    if (gatewayCode) await db.from('gateways').delete().eq('code', gatewayCode)
  })

  let consoleSpies: ReturnType<typeof vi.spyOn>[] = []
  beforeEach(() => {
    calls = []
    vi.mocked(Sentry.captureMessage).mockClear()
    vi.mocked(Sentry.captureException).mockClear()
    consoleSpies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}))
  })
  afterEach(() => consoleSpies.forEach((s) => s.mockRestore()))

  const logged = (event: string) =>
    consoleSpies
      .flatMap((s) => s.mock.calls)
      .map(([line]) => String(line))
      .filter((line) => line.includes(`"${event}"`))
      .map((line) => JSON.parse(line))
  const sentryMessages = (text: string) => vi.mocked(Sentry.captureMessage).mock.calls.filter(([m]) => String(m).includes(text))

  async function openSession(): Promise<string> {
    const tag = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    const { data: cust, error: custErr } = await db.from('customers').insert({ space_id: spaceId, email: `b-${tag}@integration.test` }).select('id').single()
    if (custErr) throw custErr
    const { data: sess, error: sessErr } = await db
      .from('checkout_sessions')
      .insert({ payment_link_id: paymentLinkId, customer_id: cust.id, expires_at: new Date(Date.now() + 3_600_000).toISOString() })
      .select('id').single()
    if (sessErr) throw sessErr
    sessionIds.push(sess.id)
    return sess.id
  }

  /** An attempt of `sessionId` in the given status, due for polling. */
  async function attempt(sessionId: string, status: TransactionStatus = TransactionStatus.pending) {
    const externalId = `sib-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    const { row } = await upsertTransaction({ session_id: sessionId, space_id: spaceId, external_id: externalId, gateway_credential_id: credentialId, amount: 100, currency: 'XOF' })
    if (status === TransactionStatus.processing) await writeTransactionStatus(row.id, TransactionStatus.pending, 'start_processing')
    if (status === TransactionStatus.failed) await writeTransactionStatus(row.id, TransactionStatus.pending, 'payment_failed', { failureReason: FailureReason.unknown })
    await db.from('transactions').update({ next_poll_at: new Date(Date.now() - 1000).toISOString() }).eq('id', row.id)
    const { data } = await db.from('transactions').select('poll_count, next_poll_at, created_at').eq('id', row.id).single()
    return { id: row.id, externalId, external_id: externalId, sessionId, ...data }
  }
  const statusOf = async (id: string) => (await db.from('transactions').select('payment_status, failure_reason').eq('id', id).single()).data
  const sessionStatus = async (id: string) => (await db.from('checkout_sessions').select('status').eq('id', id).single()).data.status
  const fakeGateway = (status: NormalizedStatus | null, g?: Promise<void>): PaymentGateway => ({
    name: 'fake',
    publicKey: 'pk_test',
    initiatePayment: async () => {
      throw new Error('never called')
    },
    captureDirect: async () => {
      throw new Error('never called')
    },
    getTransactionStatus: async (externalId) => {
      calls.push(externalId)
      if (g) await g
      return status
    },
    normalizeFailureReason: () => FailureReason.unknown,
  })
  const pollDeps = (status: NormalizedStatus | null, g?: Promise<void>) => ({ loadGateway: async () => fakeGateway(status, g) })
  const credential = () => ({ id: credentialId, gateway: gatewayCode })

  /** The next polling run, for this sibling, as the database now holds it. */
  const pollSibling = async (id: string, status: NormalizedStatus | null, g?: Promise<void>) => {
    const { data } = await db.from('transactions').select('id, external_id, initiation_mode, poll_count, next_poll_at, created_at').eq('id', id).single()
    return pollAttempt({ ...data, credential: credential() }, pollDeps(status, g))
  }
  const PENDING: NormalizedStatus = { status: 'processing', money: MONEY }
  const PAID: NormalizedStatus = { status: 'succeeded', money: MONEY }

  // ---------------------------------------------------------------------------
  it('one attempt succeeds → session reussie, the other ACTIVE attempts are due at once, then expired after a GET; a failed one stays failed', async () => {
    const s = await openSession()
    const winner = await attempt(s, TransactionStatus.processing)
    const pending = await attempt(s, TransactionStatus.pending)
    const processing = await attempt(s, TransactionStatus.processing)
    const failed = await attempt(s, TransactionStatus.failed)

    const result = await verifyAndFetchStatus(winner.externalId, provider(SUCCEEDED), 0)

    expect(result).toMatchObject({ decision: 'status_written', newStatus: 'succeeded' })
    expect(calls).toEqual([winner.externalId])
    expect(await sessionStatus(s)).toBe('reussie')
    expect((await statusOf(pending.id)).payment_status).toBe('pending')
    expect((await statusOf(processing.id)).payment_status).toBe('processing')
    calls = []
    for (const sibling of [pending, processing]) {
      expect(await pollSibling(sibling.id, PENDING)).toBe('expired')
      expect((await statusOf(sibling.id)).payment_status).toBe('expired')
    }
    expect(calls).toEqual([pending.externalId, processing.externalId])
    expect(await statusOf(failed.id)).toEqual({ payment_status: 'failed', failure_reason: 'unknown' })
    expect(logged('sibling_expired_by_polling').map((l) => l.transactionId)).toEqual([pending.id, processing.id])
  })

  it('session ALREADY reussie + a second success → remaining sibling due, then expired after its GET, double payment reported', async () => {
    // State left by data from before the decision (e.g. 115051477): the session
    // was paid while other attempts stayed active (no attempt can be ADDED to a
    // reussie session — trigger 0018 — so they all exist beforehand).
    const s = await openSession()
    const first = await attempt(s, TransactionStatus.processing)
    const second = await attempt(s, TransactionStatus.processing)
    const leftover = await attempt(s, TransactionStatus.pending)
    await writeTransactionStatus(first.id, TransactionStatus.processing, 'payment_succeeded')
    await db.from('checkout_sessions').update({ status: 'reussie' }).eq('id', s)
    vi.mocked(Sentry.captureMessage).mockClear()

    await verifyAndFetchStatus(second.externalId, provider(SUCCEEDED), 0)

    expect((await statusOf(second.id)).payment_status).toBe('succeeded')
    expect(await pollSibling(leftover.id, PENDING)).toBe('expired')
    expect(sentryMessages('Several successful attempts')).toHaveLength(1)
    expect(logged('double_payment_on_session')).toHaveLength(1)
  })

  it('polling: an active attempt of a session already reussie is expired after ONE GET, never without a clear answer', async () => {
    const s = await openSession()
    const stray = await attempt(s, TransactionStatus.processing)
    await db.from('checkout_sessions').update({ status: 'reussie' }).eq('id', s)

    // No trustworthy answer: kept.
    expect(await pollSibling(stray.id, null)).toBe('rescheduled')
    expect((await statusOf(stray.id)).payment_status).toBe('processing')
    calls = []
    expect(await pollSibling(stray.id, PENDING)).toBe('expired')
    expect(calls).toEqual([stray.externalId])
    expect((await statusOf(stray.id)).payment_status).toBe('expired')
    expect(logged('sibling_expired_by_polling')).toEqual([{ event: 'sibling_expired_by_polling', sessionId: s, transactionId: stray.id, externalId: stray.externalId }])
  })

  it('polling: the sibling was paid too → recorded, double payment reported, never expired', async () => {
    const s = await openSession()
    const winner = await attempt(s, TransactionStatus.processing)
    const sibling = await attempt(s, TransactionStatus.processing)
    await verifyAndFetchStatus(winner.externalId, provider(SUCCEEDED), 0)
    vi.mocked(Sentry.captureMessage).mockClear()

    expect(await pollSibling(sibling.id, PAID)).toBe('resolved')
    expect((await statusOf(sibling.id)).payment_status).toBe('succeeded')
    expect(sentryMessages('Several successful attempts')).toHaveLength(1)
    expect(sentryMessages('already closed attempt')).toHaveLength(0)
  })

  it('late webhook SUCCEEDED on an expired sibling → succeeded, recorded and reported (closed attempt + double payment)', async () => {
    const s = await openSession()
    const winner = await attempt(s, TransactionStatus.processing)
    const sibling = await attempt(s, TransactionStatus.pending)
    await verifyAndFetchStatus(winner.externalId, provider(SUCCEEDED), 0)
    expect(await pollSibling(sibling.id, PENDING)).toBe('expired')
    vi.mocked(Sentry.captureMessage).mockClear()

    const result = await verifyAndFetchStatus(sibling.externalId, provider(SUCCEEDED), 0)

    expect(result).toMatchObject({ decision: 'status_written', newStatus: 'succeeded' })
    expect((await statusOf(sibling.id)).payment_status).toBe('succeeded')
    expect(sentryMessages('already closed attempt')).toHaveLength(1)
    expect(sentryMessages('Several successful attempts')).toHaveLength(1)
    expect(await sessionStatus(s)).toBe('reussie')
  })

  it('late webhook FAILED on an expired sibling → failed with its reason', async () => {
    const s = await openSession()
    const winner = await attempt(s, TransactionStatus.processing)
    const sibling = await attempt(s, TransactionStatus.processing)
    await verifyAndFetchStatus(winner.externalId, provider(SUCCEEDED), 0)
    expect(await pollSibling(sibling.id, PENDING)).toBe('expired')

    await verifyAndFetchStatus(sibling.externalId, provider(FAILED), 0)

    expect(await statusOf(sibling.id)).toEqual({ payment_status: 'failed', failure_reason: 'insufficient_balance' })
  })

  // --- races ---------------------------------------------------------------------
  it('race 1: polling GET in flight on a sibling while another attempt succeeds → the check asked for meanwhile is kept, the next one expires it', async () => {
    const s = await openSession()
    const winner = await attempt(s, TransactionStatus.processing)
    const sibling = await attempt(s, TransactionStatus.processing)
    const g = gate()

    const polling = pollAttempt({ ...sibling, credential: credential() }, pollDeps({ status: 'processing', money: MONEY }, g.promise))
    await new Promise((r) => setTimeout(r, 300)) // the poll has claimed and is waiting on its GET
    await verifyAndFetchStatus(winner.externalId, provider(SUCCEEDED), 0)
    g.open()

    expect(await polling).toBe('rescheduled')
    const { data } = await db.from('transactions').select('next_poll_at').eq('id', sibling.id).single()
    expect(new Date(data.next_poll_at).getTime()).toBeLessThanOrEqual(Date.now() + 5_000) // still due, not pushed back
    expect(await pollSibling(sibling.id, PENDING)).toBe('expired')
  })

  it('race 1 bis: that in-flight GET reports SUCCEEDED → recorded as succeeded and the double payment reported', async () => {
    const s = await openSession()
    const winner = await attempt(s, TransactionStatus.processing)
    const sibling = await attempt(s, TransactionStatus.processing)
    const g = gate()

    const polling = pollAttempt({ ...sibling, credential: credential() }, pollDeps({ status: 'succeeded', money: MONEY }, g.promise))
    await new Promise((r) => setTimeout(r, 300))
    await verifyAndFetchStatus(winner.externalId, provider(SUCCEEDED), 0)
    vi.mocked(Sentry.captureMessage).mockClear()
    g.open()
    await polling

    expect((await statusOf(sibling.id)).payment_status).toBe('succeeded')
    expect(sentryMessages('Several successful attempts')).toHaveLength(1)
  })

  it('race 2: webhook GET in flight on a sibling while polling expires it → the authenticated status wins, nothing lost', async () => {
    const s = await openSession()
    const winner = await attempt(s, TransactionStatus.processing)
    const sibling = await attempt(s, TransactionStatus.processing)
    const g = gate()

    const webhook = verifyAndFetchStatus(sibling.externalId, provider(FAILED, g.promise), 0)
    await new Promise((r) => setTimeout(r, 200))
    await verifyAndFetchStatus(winner.externalId, provider(SUCCEEDED), 0)
    expect(await pollSibling(sibling.id, PENDING)).toBe('expired') // meanwhile
    g.open()

    expect(await webhook).toMatchObject({ decision: 'status_written', newStatus: 'failed' })
    expect(await statusOf(sibling.id)).toEqual({ payment_status: 'failed', failure_reason: 'insufficient_balance' })
  })

  it('race 3: two attempts succeed almost together → both succeeded, session reussie once, double payment reported once', async () => {
    const s = await openSession()
    const a = await attempt(s, TransactionStatus.processing)
    const b = await attempt(s, TransactionStatus.processing)

    await Promise.all([verifyAndFetchStatus(a.externalId, provider(SUCCEEDED), 0), verifyAndFetchStatus(b.externalId, provider(SUCCEEDED), 0)])

    expect((await statusOf(a.id)).payment_status).toBe('succeeded')
    expect((await statusOf(b.id)).payment_status).toBe('succeeded')
    expect(await sessionStatus(s)).toBe('reussie')
    expect(sentryMessages('Several successful attempts')).toHaveLength(1)
  })

  it("race 4: the 7th check of a sibling is in flight when another attempt succeeds → asked again, then expired once, no error", async () => {
    const s = await openSession()
    const winner = await attempt(s, TransactionStatus.processing)
    const sibling = await attempt(s, TransactionStatus.processing)
    await db.from('transactions').update({ poll_count: 6 }).eq('id', sibling.id)
    const g = gate()

    const polling = pollAttempt({ ...sibling, poll_count: 6, credential: credential() }, pollDeps({ status: 'processing', money: MONEY }, g.promise))
    await new Promise((r) => setTimeout(r, 300))
    await verifyAndFetchStatus(winner.externalId, provider(SUCCEEDED), 0)
    g.open()

    expect(await polling).toBe('rescheduled')
    expect(await pollSibling(sibling.id, PENDING)).toBe('expired')
    expect((await statusOf(sibling.id)).payment_status).toBe('expired')
    expect(Sentry.captureException).not.toHaveBeenCalled()
  })
})
