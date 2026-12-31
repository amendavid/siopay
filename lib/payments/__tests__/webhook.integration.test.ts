/**
 * Integration test — runs against the real remote Supabase database.
 * Requires NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in .env.local.
 * Run explicitly: npm run test:integration
 *
 * Incoming webhook = a "you may verify" signal (no signature check, decision of
 * 20 Sept). Only the reference is extracted; the status always comes from the
 * vendor-authenticated GET. The gateway is simulated; the database is real.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest'
import { createClient } from '@supabase/supabase-js'

vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }))
import * as Sentry from '@sentry/nextjs'

import { handleGatewayWebhook } from '../webhook'
import { registerWebhookSchema } from '../webhook-schemas'
import { fedapayWebhookSchema } from '../gateways/fedapay/webhook'
import { upsertTransaction, writeTransactionStatus } from '../idempotence'
import { pollAttempt } from '../polling'
import type { NormalizedStatus, PaymentGateway } from '../gateway'
import { FailureReason, TransactionStatus } from '../types'

const SKIP = !process.env.NEXT_PUBLIC_SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY
const MONEY = { amount: 100, currency: 'XOF' }

describe.skipIf(SKIP)('handleGatewayWebhook — real DB, simulated gateway', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let db: any
  let userId: string
  let spaceId: string
  let gatewayCode: string
  let otherGatewayCode: string
  let credentialId: string
  let paymentLinkId: string
  const sessionIds: string[] = []

  let loadCalls: number
  let statusCalls: string[]
  let statusCallTimes: number[] = []
  let reported: NormalizedStatus | null
  const fakeGateway: PaymentGateway = {
    name: 'fake',
    publicKey: 'pk_test',
    captureDirect: async () => {
      throw new Error('direct capture is never called in this test')
    },
    initiatePayment: async () => {
      throw new Error('never called by the webhook path')
    },
    getTransactionStatus: async (externalId) => {
      statusCalls.push(externalId)
      statusCallTimes.push(Date.now())
      return reported
    },
    normalizeFailureReason: () => FailureReason.unknown,
  }
  // defer: deferred re-checks are not run in the tests that only look at the window itself.
  const deps = { loadGateway: async () => { loadCalls++; return fakeGateway }, defer: () => {} }

  beforeAll(async () => {
    db = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, {
      auth: { autoRefreshToken: false, persistSession: false },
    })
    const ts = Date.now()
    gatewayCode = `test_gw_wh_${ts}`
    otherGatewayCode = `test_gw_wh_other_${ts}`
    registerWebhookSchema(gatewayCode, fedapayWebhookSchema)
    registerWebhookSchema(otherGatewayCode, fedapayWebhookSchema)

    const { error: gwErr } = await db.from('gateways').insert({ code: gatewayCode, name: 'Integration Test Gateway (webhook)' })
    if (gwErr) throw gwErr
    // What the gateway can do (0040): required before any method strategy.
    const { error: gsErr } = await db.from('gateway_strategies').insert([
      { gateway_code: gatewayCode, strategy: 'direct', initiation_mode: 'create_then_capture' },
      { gateway_code: gatewayCode, strategy: 'widget', initiation_mode: 'create_then_capture' },
    ])
    if (gsErr) throw gsErr
    const { data: authData, error: authErr } = await db.auth.admin.createUser({
      email: `test-wh-${ts}@siopay-integration.test`,
      password: 'unused-test-password',
      email_confirm: true,
    })
    if (authErr) throw authErr
    userId = authData.user.id
    const { data: acct, error: acctErr } = await db
      .from('accounts').insert({ user_id: userId, currency_zone: 'XOF', display_currency: 'XOF' }).select('id').single()
    if (acctErr) throw acctErr
    const { data: sp, error: spErr } = await db
      .from('spaces').insert({ account_id: acct.id, name: 'Integration Test Space (webhook)', slug: `it-wh-space-${ts}` }).select('id').single()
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
      .insert({ space_id: spaceId, title: 'Offer (webhook)', delivery_config: { type: 'manual' }, base_price_amount: 100, base_price_currency: 'XOF', payment_mode: 'unique' })
      .select('id').single()
    if (offErr) throw offErr
    const { data: pl, error: plErr } = await db
      .from('payment_links').insert({ offer_id: off.id, space_id: spaceId, title: 'Link (webhook)', slug: `it-wh-link-${ts}` }).select('id').single()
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

  beforeEach(() => {
    loadCalls = 0
    statusCalls = []
    statusCallTimes = []
    reported = { status: 'processing', money: MONEY }
  })

  async function pendingAttempt(): Promise<{ id: string; sessionId: string; externalId: string }> {
    const tag = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    const { data: cust, error: custErr } = await db.from('customers').insert({ space_id: spaceId, email: `b-${tag}@integration.test` }).select('id').single()
    if (custErr) throw custErr
    const { data: sess, error: sessErr } = await db
      .from('checkout_sessions')
      .insert({ payment_link_id: paymentLinkId, customer_id: cust.id, expires_at: new Date(Date.now() + 3_600_000).toISOString() })
      .select('id').single()
    if (sessErr) throw sessErr
    sessionIds.push(sess.id)
    const externalId = String(900_000_000 + Math.floor(Math.random() * 99_999_999))
    const { row } = await upsertTransaction({ session_id: sess.id, space_id: spaceId, external_id: externalId, gateway_credential_id: credentialId, amount: 100, currency: 'XOF' })
    return { id: row.id, sessionId: sess.id, externalId }
  }

  const forgedApproved = (id: string) => ({ name: 'transaction.approved', entity: { id: Number(id), status: 'approved', amount: 100 } })

  async function state(a: { id: string; sessionId: string }) {
    const { data: tx } = await db.from('transactions').select('payment_status').eq('id', a.id).single()
    const { data: s } = await db.from('checkout_sessions').select('status').eq('id', a.sessionId).single()
    return { payment_status: tx.payment_status, session: s.status }
  }

  it('forged "approved" payload, gateway says still pending → ONE real GET, not paid, session stays ouverte', async () => {
    const a = await pendingAttempt()

    await handleGatewayWebhook(gatewayCode, forgedApproved(a.externalId), deps)

    expect(statusCalls).toEqual([a.externalId])
    expect(await state(a)).toEqual({ payment_status: 'processing', session: 'ouverte' })
  })

  it('payload says approved, gateway says failed → failed: the payload status is never read', async () => {
    const a = await pendingAttempt()
    reported = { status: 'failed', money: MONEY, failureReason: FailureReason.insufficient_balance }

    await handleGatewayWebhook(gatewayCode, forgedApproved(a.externalId), deps)

    expect(await state(a)).toEqual({ payment_status: 'failed', session: 'ouverte' })
  })

  it('gateway confirms the payment → succeeded, session reussie', async () => {
    const a = await pendingAttempt()
    reported = { status: 'succeeded', money: MONEY }

    const result = await handleGatewayWebhook(gatewayCode, forgedApproved(a.externalId), deps)

    expect(result).toMatchObject({ decision: 'status_written', newStatus: 'succeeded', externalId: a.externalId, eventName: 'transaction.approved' })
    expect(await state(a)).toEqual({ payment_status: 'succeeded', session: 'reussie' })
  })

  it('unknown reference → nothing loaded, no outbound call', async () => {
    const result = await handleGatewayWebhook(gatewayCode, forgedApproved('123456789012'), deps)
    expect({ decision: result.decision, loadCalls, statusCalls }).toEqual({ decision: 'ignored_unknown', loadCalls: 0, statusCalls: [] })
  })

  it('terminal attempt (already succeeded) → no credential decrypted, no outbound call', async () => {
    const a = await pendingAttempt()
    await writeTransactionStatus(a.id, TransactionStatus.pending, 'payment_succeeded')

    const result = await handleGatewayWebhook(gatewayCode, forgedApproved(a.externalId), deps)

    expect({ decision: result.decision, loadCalls, statusCalls }).toEqual({ decision: 'ignored_terminal', loadCalls: 0, statusCalls: [] })
  })

  it('reference known but under ANOTHER gateway code → treated as unknown, no outbound call', async () => {
    const a = await pendingAttempt()
    const result = await handleGatewayWebhook(otherGatewayCode, forgedApproved(a.externalId), deps)
    expect({ decision: result.decision, loadCalls, statusCalls }).toEqual({ decision: 'ignored_unknown', loadCalls: 0, statusCalls: [] })
  })

  it('burst of webhooks on one reference → anti-rafale: a single outbound call', async () => {
    const a = await pendingAttempt()
    const decisions: string[] = []
    for (let i = 0; i < 5; i++) decisions.push((await handleGatewayWebhook(gatewayCode, forgedApproved(a.externalId), deps)).decision)
    expect(statusCalls).toEqual([a.externalId])
    // Never dropped (decision of 22 Dec): one deferred re-check, the others coalesced.
    expect(decisions.slice(1)).toEqual(['throttled_deferred', 'throttled_coalesced', 'throttled_coalesced', 'throttled_coalesced'])
  })

  it('non-transaction event → ignored before any DB read or outbound call', async () => {
    const result = await handleGatewayWebhook(gatewayCode, { name: 'customer.created', entity: { id: 1 } }, deps)
    expect({ result, loadCalls, statusCalls }).toEqual({ result: { decision: 'ignored_unknown', externalId: null, eventName: null }, loadCalls: 0, statusCalls: [] })
  })

  // --- Resilience to ANY event configuration (decision of 22 Dec): SioPay never
  // depends on the events the vendor ticked; the event name is never read. ----
  describe('whatever the events ticked by the vendor', () => {
    const event = (name: string, id: string | number) => ({ name, object: 'transaction', entity: { id: Number(id), status: 'whatever' } })

    it('transaction.created on a reference not yet in our base → ignored_unknown, zero outbound call', async () => {
      const result = await handleGatewayWebhook(gatewayCode, event('transaction.created', '987654321098'), deps)
      expect({ decision: result.decision, loadCalls, statusCalls }).toEqual({ decision: 'ignored_unknown', loadCalls: 0, statusCalls: [] })
    })

    it('transaction.updated (several) on an active attempt → ONE GET, the anti-rafale holds', async () => {
      const a = await pendingAttempt()
      const decisions: string[] = []
      for (let i = 0; i < 3; i++) decisions.push((await handleGatewayWebhook(gatewayCode, event('transaction.updated', a.externalId), deps)).decision)
      expect(statusCalls).toEqual([a.externalId])
      expect(decisions).toEqual(['status_written', 'throttled_deferred', 'throttled_coalesced'])
    })

    it('transaction.transferred after approved → ignored_terminal, zero outbound call', async () => {
      const a = await pendingAttempt()
      await writeTransactionStatus(a.id, TransactionStatus.pending, 'payment_succeeded')
      const result = await handleGatewayWebhook(gatewayCode, event('transaction.transferred', a.externalId), deps)
      expect({ decision: result.decision, loadCalls, statusCalls }).toEqual({ decision: 'ignored_terminal', loadCalls: 0, statusCalls: [] })
    })

    it('an attempt without ANY webhook (none configured) → resolved by the polling alone', async () => {
      const a = await pendingAttempt()
      await db.from('transactions').update({ next_poll_at: new Date(Date.now() - 1000).toISOString() }).eq('id', a.id)
      const { data } = await db.from('transactions').select('poll_count, next_poll_at, created_at').eq('id', a.id).single()
      reported = { status: 'succeeded', money: MONEY }

      const outcome = await pollAttempt(
        { id: a.id, external_id: a.externalId, poll_count: data.poll_count, next_poll_at: data.next_poll_at, created_at: data.created_at, credential: { id: credentialId, gateway: gatewayCode } },
        deps,
      )

      expect(outcome).toBe('resolved')
      expect(await state(a)).toEqual({ payment_status: 'succeeded', session: 'reussie' })
    })
  })

  // --- Anti-rafale WITHOUT signal loss (decision of 22 Dec, option A): a
  // throttled webhook is never dropped — ONE re-check at the end of the window.
  describe('throttled webhooks are deferred, never dropped', () => {
    const WINDOW = 3_000 // ms: the real 5 s window, shortened — still longer than a webhook's DB round trips
    let pending: Promise<void>[]
    let lines: Record<string, unknown>[]
    let spies: ReturnType<typeof vi.spyOn>[]
    const deferDeps = () => ({
      ...deps,
      minIntervalMs: WINDOW,
      defer: (task: () => Promise<void>, delayMs: number) => {
        pending.push(new Promise<void>((r) => setTimeout(r, delayMs)).then(task))
      },
    })
    const event = (name: string, id: string) => ({ name, object: 'transaction', entity: { id: Number(id) } })
    const settle = async () => {
      while (pending.length) await Promise.all(pending.splice(0))
    }
    const journal = () => lines.filter((l) => String(l.decision).startsWith('deferred_') || String(l.decision).startsWith('throttled'))

    beforeEach(() => {
      pending = []
      lines = []
      spies = (['info', 'warn'] as const).map((m) =>
        vi.spyOn(console, m).mockImplementation((...args: unknown[]) => {
          const line = args[0]
          if (typeof line === 'string' && line.includes('"webhook_decision"')) lines.push(JSON.parse(line))
        }),
      )
    })
    afterEach(() => spies.forEach((s) => s.mockRestore()))

    it('created then canceled ~3 s later (real sequence of 22 Dec) → the re-check writes failed WITH its cause', async () => {
      const a = await pendingAttempt()
      reported = { status: 'processing', money: MONEY }
      expect((await handleGatewayWebhook(gatewayCode, event('transaction.created', a.externalId), deferDeps())).decision).toBe('status_written')

      reported = { status: 'failed', money: MONEY, failureReason: FailureReason.insufficient_balance }
      expect((await handleGatewayWebhook(gatewayCode, event('transaction.canceled', a.externalId), deferDeps())).decision).toBe('throttled_deferred')
      await settle()

      const { data } = await db.from('transactions').select('payment_status, failure_reason').eq('id', a.id).single()
      expect(data).toEqual({ payment_status: 'failed', failure_reason: 'insufficient_balance' })
      expect(journal()).toEqual([expect.objectContaining({ externalId: a.externalId, decision: 'deferred_status_written' })])
    })

    it('three webhooks in the window → ONE re-check only', async () => {
      const a = await pendingAttempt()
      const decisions: string[] = []
      for (let i = 0; i < 4; i++) decisions.push((await handleGatewayWebhook(gatewayCode, event('transaction.updated', a.externalId), deferDeps())).decision)
      await settle()
      expect(decisions).toEqual(['status_written', 'throttled_deferred', 'throttled_coalesced', 'throttled_coalesced'])
      expect(statusCalls).toEqual([a.externalId, a.externalId])
    })

    it('throttled webhook on an EXPIRED sibling, then approved → succeeded, double payment reported', async () => {
      const winner = await pendingAttempt()
      const { data: w } = await db.from('transactions').select('session_id').eq('id', winner.id).single()
      const { row: sibling } = await upsertTransaction({ session_id: w.session_id, space_id: spaceId, external_id: String(900_000_000 + Math.floor(Math.random() * 99_999_999)), gateway_credential_id: credentialId, amount: 100, currency: 'XOF' })
      reported = { status: 'succeeded', money: MONEY }
      await handleGatewayWebhook(gatewayCode, event('transaction.approved', winner.externalId), deferDeps())
      // Expired by polling after its own GET (31 Dec): written here directly.
      await writeTransactionStatus(sibling.id, TransactionStatus.pending, 'expire')

      reported = { status: 'processing', money: MONEY }
      await handleGatewayWebhook(gatewayCode, event('transaction.updated', String(sibling.external_id)), deferDeps())
      reported = { status: 'succeeded', money: MONEY }
      vi.mocked(Sentry.captureMessage).mockClear()
      expect((await handleGatewayWebhook(gatewayCode, event('transaction.approved', String(sibling.external_id)), deferDeps())).decision).toBe('throttled_deferred')
      await settle()

      expect((await db.from('transactions').select('payment_status').eq('id', sibling.id).single()).data.payment_status).toBe('succeeded')
      expect(vi.mocked(Sentry.captureMessage).mock.calls.map(([m]) => m)).toContain('Several successful attempts on one checkout session')
    })

    it('reference turned terminal before the re-check → deferred_ignored_terminal, no second GET', async () => {
      const a = await pendingAttempt()
      await handleGatewayWebhook(gatewayCode, event('transaction.updated', a.externalId), deferDeps())
      expect((await handleGatewayWebhook(gatewayCode, event('transaction.approved', a.externalId), deferDeps())).decision).toBe('throttled_deferred')
      await writeTransactionStatus(a.id, TransactionStatus.processing, 'payment_succeeded')
      await settle()
      expect(statusCalls).toEqual([a.externalId])
      expect(journal()).toEqual([expect.objectContaining({ decision: 'deferred_ignored_terminal' })])
    })

    it('flood of forged webhooks on one reference → never more than one GET per window', async () => {
      const a = await pendingAttempt()
      for (let i = 0; i < 20; i++) await handleGatewayWebhook(gatewayCode, event('transaction.approved', a.externalId), deferDeps())
      await settle()
      // 20 webhooks over several windows: one GET per window at most, and the
      // last signal is never dropped (a deferred re-check closes the flood).
      expect(statusCalls.length).toBeGreaterThanOrEqual(2)
      expect(statusCalls.length).toBeLessThan(20)
      // The window is measured when the decision is taken, BEFORE the DB read
      // that precedes the GET: GET times carry that read's latency jitter
      // (tolerance 1 s), the decisions themselves are a full window apart.
      for (let i = 1; i < statusCallTimes.length; i++) expect(statusCallTimes[i] - statusCallTimes[i - 1]).toBeGreaterThanOrEqual(WINDOW - 1_000)
      expect(journal().filter((l) => String(l.decision).startsWith('deferred_')).length).toBeGreaterThanOrEqual(1)
    })
  })
})
