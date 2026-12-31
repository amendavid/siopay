/**
 * Integration test — runs against the real remote Supabase database.
 * Requires NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in .env.local.
 * Run explicitly: npm run test:integration
 *
 * Autonomous polling (pollDueAttempts / pollAttempt) with a simulated gateway.
 * Every call is scoped to this test's credential (credentialIds): the remote
 * database is also production, real attempts must never be polled here.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest'
import { createClient } from '@supabase/supabase-js'

vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }))
import * as Sentry from '@sentry/nextjs'

import { pollAttempt, pollDueAttempts, POLL_SCHEDULE_MINUTES } from '../polling'
import { upsertTransaction } from '../idempotence'
import type { NormalizedStatus, PaymentGateway } from '../gateway'
import { FailureReason } from '../types'

const SKIP = !process.env.NEXT_PUBLIC_SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY
const MONEY = { amount: 100, currency: 'XOF' }
const MIN = 60_000

describe.skipIf(SKIP)('pollDueAttempts — real DB, simulated gateway', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let db: any
  let userId: string
  let spaceId: string
  let gatewayCode: string
  let credentialId: string
  let paymentLinkId: string
  const sessionIds: string[] = []

  let statusCalls: string[]
  let reported: (externalId: string) => NormalizedStatus | null
  const fakeGateway: PaymentGateway = {
    name: 'fake',
    publicKey: 'pk_test',
    captureDirect: async () => {
      throw new Error('direct capture is never called in this test')
    },
    initiatePayment: async () => {
      throw new Error('never called by polling')
    },
    getTransactionStatus: async (externalId) => {
      statusCalls.push(externalId)
      // Let a concurrent run reach the same attempt before this one answers.
      await new Promise((r) => setTimeout(r, 30))
      return reported(externalId)
    },
    normalizeFailureReason: () => FailureReason.unknown,
  }
  const run = (opts: { limit?: number } = {}) =>
    pollDueAttempts({ deps: { loadGateway: async () => fakeGateway }, credentialIds: [credentialId], ...opts })

  beforeAll(async () => {
    db = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, {
      auth: { autoRefreshToken: false, persistSession: false },
    })
    const ts = Date.now()
    gatewayCode = `test_gw_poll_${ts}`
    const { error: gwErr } = await db.from('gateways').insert({ code: gatewayCode, name: 'Integration Test Gateway (polling)' })
    if (gwErr) throw gwErr
    // What the gateway can do (0040): required before any method strategy.
    const { error: gsErr } = await db.from('gateway_strategies').insert([
      { gateway_code: gatewayCode, strategy: 'direct', initiation_mode: 'create_then_capture' },
      { gateway_code: gatewayCode, strategy: 'widget', initiation_mode: 'create_then_capture' },
    ])
    if (gsErr) throw gsErr
    const { data: authData, error: authErr } = await db.auth.admin.createUser({
      email: `test-poll-${ts}@siopay-integration.test`,
      password: 'unused-test-password',
      email_confirm: true,
    })
    if (authErr) throw authErr
    userId = authData.user.id
    const { data: acct, error: acctErr } = await db
      .from('accounts').insert({ user_id: userId, currency_zone: 'XOF', display_currency: 'XOF' }).select('id').single()
    if (acctErr) throw acctErr
    const { data: sp, error: spErr } = await db
      .from('spaces').insert({ account_id: acct.id, name: 'Integration Test Space (polling)', slug: `it-poll-space-${ts}` }).select('id').single()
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
      .insert({ space_id: spaceId, title: 'Offer (polling)', delivery_config: { type: 'manual' }, base_price_amount: 100, base_price_currency: 'XOF', payment_mode: 'unique' })
      .select('id').single()
    if (offErr) throw offErr
    const { data: pl, error: plErr } = await db
      .from('payment_links').insert({ offer_id: off.id, space_id: spaceId, title: 'Link (polling)', slug: `it-poll-link-${ts}` }).select('id').single()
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
  beforeEach(async () => {
    statusCalls = []
    reported = () => ({ status: 'processing', money: MONEY })
    vi.mocked(Sentry.captureMessage).mockClear()
    consoleSpies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m))
    // Each test starts with no due attempt left over from a previous one.
    await db.from('transactions').update({ next_poll_at: new Date(Date.now() + 60 * MIN).toISOString() }).eq('gateway_credential_id', credentialId)
  })
  afterEach(() => consoleSpies.forEach((s) => s.mockRestore()))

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

  /** A pending attempt, made due `lateMs` ago (or due in the future when negative). */
  async function attempt(opts: { sessionId?: string; lateMs?: number; pollCount?: number } = {}) {
    const sessionId = opts.sessionId ?? (await openSession())
    const externalId = `poll-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    const { row } = await upsertTransaction({ session_id: sessionId, space_id: spaceId, external_id: externalId, gateway_credential_id: credentialId, amount: 100, currency: 'XOF' })
    await db
      .from('transactions')
      .update({ next_poll_at: new Date(Date.now() - (opts.lateMs ?? 1000)).toISOString(), poll_count: opts.pollCount ?? 0 })
      .eq('id', row.id)
    return { id: row.id, externalId, sessionId }
  }

  async function read(id: string): Promise<{ payment_status: string; poll_count: number; next_poll_at: string; created_at: string }> {
    const { data, error } = await db.from('transactions').select('payment_status, poll_count, next_poll_at, created_at').eq('id', id).single()
    if (error) throw error
    return data
  }

  const makeDue = (id: string) => db.from('transactions').update({ next_poll_at: new Date(Date.now() - 1000).toISOString() }).eq('id', id)

  it('selects due attempts only', async () => {
    const due = await attempt()
    const notYet = await attempt({ lateMs: -5 * MIN })

    await run()

    expect(statusCalls).toEqual([due.externalId])
    expect((await read(notYet.id)).poll_count).toBe(0)
  })

  it('two simultaneous runs → each attempt reserved by CAS, a single GET per attempt', async () => {
    const attempts = [await attempt(), await attempt(), await attempt()]

    const [a, b] = await Promise.all([run(), run()])

    expect([...statusCalls].sort()).toEqual(attempts.map((x) => x.externalId).sort())
    expect(a.checked + b.checked).toBe(3)
    // A run that selected an attempt already reserved by the other skips it;
    // one that selects after the reservation does not see it at all.
    expect(a.skipped + b.skipped).toBe(a.selected + b.selected - 3)
    for (const x of attempts) expect((await read(x.id)).poll_count).toBe(1)
  })

  it('CAS reservation, deterministic: two checks of the SAME read attempt at once → one runs, one skips, one GET', async () => {
    const a = await attempt()
    const { data } = await db.from('transactions').select('id, external_id, poll_count, next_poll_at, created_at').eq('id', a.id).single()
    const read = { ...data, credential: { id: credentialId, gateway: gatewayCode } }
    const deps = { loadGateway: async () => fakeGateway }

    const outcomes = await Promise.all([pollAttempt(read, deps), pollAttempt(read, deps)])

    expect([...outcomes].sort()).toEqual(['rescheduled', 'skipped'])
    expect(statusCalls).toEqual([a.externalId])
  })

  it('progression: after a check still pending, poll_count +1 and next check at created_at + 2 min', async () => {
    const a = await attempt()

    const summary = await run()

    const row = await read(a.id)
    expect(summary.rescheduled).toBe(1)
    expect(row.payment_status).toBe('processing') // the real gateway status was written
    expect(row.poll_count).toBe(1)
    const expected = new Date(row.created_at).getTime() + POLL_SCHEDULE_MINUTES[1] * MIN
    expect(Math.abs(new Date(row.next_poll_at).getTime() - expected)).toBeLessThan(1000)
  })

  it('a check that is overdue (trigger was down) is rescheduled from now, never in the past', async () => {
    const a = await attempt({ lateMs: 20 * MIN })
    await db.from('transactions').update({ created_at: new Date(Date.now() - 25 * MIN).toISOString() }).eq('id', a.id)

    const before = Date.now() // read before the run: a slow network must not count
    await run()

    expect(new Date((await read(a.id)).next_poll_at).getTime()).toBeGreaterThanOrEqual(before)
  })

  it('expires at the 7th check, failed GETs included — not before', async () => {
    const a = await attempt()
    reported = () => {
      throw new TypeError('fetch failed')
    }

    for (let check = 1; check <= 6; check++) {
      await makeDue(a.id)
      await run()
      expect(await read(a.id)).toMatchObject({ payment_status: 'pending', poll_count: check })
    }
    await makeDue(a.id)
    const last = await run()

    expect(last.expired).toBe(1)
    expect(await read(a.id)).toMatchObject({ payment_status: 'expired', poll_count: 7 })
    expect(JSON.stringify([vi.mocked(Sentry.captureMessage).mock.calls, consoleSpies.map((s) => s.mock.calls)])).not.toContain('fetch failed')
  })

  it('7th check while the gateway still says pending → expired from processing', async () => {
    const a = await attempt({ pollCount: 6 })
    const summary = await run()
    expect(summary.expired).toBe(1)
    expect(await read(a.id)).toMatchObject({ payment_status: 'expired', poll_count: 7 })
  })

  it('stops at a definitive status: succeeded is written, then never selected again', async () => {
    const a = await attempt()
    reported = () => ({ status: 'succeeded', money: MONEY })

    const summary = await run()
    await makeDue(a.id)
    statusCalls = []
    await run()

    expect(summary.resolved).toBe(1)
    expect((await read(a.id)).payment_status).toBe('succeeded')
    const { data: s } = await db.from('checkout_sessions').select('status').eq('id', a.sessionId).single()
    expect(s.status).toBe('reussie')
    expect(statusCalls).toEqual([])
  })

  it('an expired attempt is never selected again (only a late webhook can resolve it)', async () => {
    const a = await attempt({ pollCount: 6 })
    await run()
    expect((await read(a.id)).payment_status).toBe('expired')
    await makeDue(a.id)
    statusCalls = []

    await run()

    expect(statusCalls).toEqual([])
  })

  it('every active attempt of one session is checked, not only the latest', async () => {
    const sessionId = await openSession()
    const first = await attempt({ sessionId })
    const second = await attempt({ sessionId })

    await run()

    expect([...statusCalls].sort()).toEqual([first.externalId, second.externalId].sort())
  })

  it('oldest due check more than 10 min late → warning (Sentry + structured log), still processed', async () => {
    const a = await attempt({ lateMs: 15 * MIN })

    const summary = await run()

    expect(statusCalls).toEqual([a.externalId])
    expect(summary.lateByMs).toBeGreaterThan(10 * MIN)
    expect(Sentry.captureMessage).toHaveBeenCalledWith(
      expect.stringContaining('late'),
      expect.objectContaining({ level: 'warning', extra: expect.objectContaining({ lateByMinutes: expect.any(Number) }) }),
    )
    const logged = consoleSpies.flatMap((s) => s.mock.calls.map((c) => String(c[0]))).filter((l) => l.startsWith('{'))
    expect(logged.map((l) => JSON.parse(l).event)).toContain('payment_polling_late')
  })

  it('no lateness warning when checks are on time', async () => {
    await attempt()
    await run()
    expect(Sentry.captureMessage).not.toHaveBeenCalledWith(expect.stringContaining('late'), expect.anything())
  })
})
