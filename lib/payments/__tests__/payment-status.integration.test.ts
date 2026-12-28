/**
 * Integration test — runs against the real remote Supabase database.
 * Requires NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in .env.local.
 * Run explicitly: npm run test:integration
 *
 * Proves that payment_status = 'expired' is accepted by the real schema, via
 * the production write path (writeTransactionStatus, CAS). The S3 chaos test
 * never went through this status; 0018 shipped a CHECK without 'expired'
 * (fixed by migration 0027).
 *
 * Also proves that payment_status = 'failed' lands together with its
 * failure_reason in a single write — the composite CHECK
 * (payment_status = 'failed') = (failure_reason is not null) rejects either
 * column written alone.
 *
 * And that a gateway result arriving on an already-expired transaction goes
 * through the late_webhook_* events (the only ones legal from expired), via
 * the real verification path (verifyAndFetchStatus).
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest'
import { createClient } from '@supabase/supabase-js'
import { upsertTransaction, writeTransactionStatus } from '../idempotence'
import { verifyAndFetchStatus } from '../verify-transaction'

// Only Sentry is mocked (to observe alerts) — the database is real.
vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }))
import * as Sentry from '@sentry/nextjs'
import { FailureReason, TransactionStatus } from '../types'

const SKIP =
  !process.env.NEXT_PUBLIC_SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY

describe.skipIf(SKIP)('payment_status expired / failed — real DB', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let db: any
  let userId: string
  let sessionId: string
  let spaceId: string
  let paymentLinkId: string
  let gatewayCredentialId: string
  let gatewayCode: string
  const extraSessionIds: string[] = []

  beforeAll(async () => {
    db = createClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.SUPABASE_SERVICE_ROLE_KEY!,
      { auth: { autoRefreshToken: false, persistSession: false } },
    )

    const ts = Date.now()
    gatewayCode = `test_gw_exp_${ts}`

    const { error: gwErr } = await db
      .from('gateways')
      .insert({ code: gatewayCode, name: 'Integration Test Gateway (expired)' })
    if (gwErr) throw gwErr
    // What the gateway can do (0040): required before any method strategy.
    const { error: gsErr } = await db.from('gateway_strategies').insert([
      { gateway_code: gatewayCode, strategy: 'direct', initiation_mode: 'create_then_capture' },
      { gateway_code: gatewayCode, strategy: 'widget', initiation_mode: 'create_then_capture' },
    ])
    if (gsErr) throw gsErr

    const { data: authData, error: authErr } = await db.auth.admin.createUser({
      email: `test-exp-${ts}@siopay-integration.test`,
      password: 'unused-test-password',
      email_confirm: true,
    })
    if (authErr) throw authErr
    userId = authData.user.id

    const { data: acct, error: acctErr } = await db
      .from('accounts')
      .insert({ user_id: userId, currency_zone: 'XOF', display_currency: 'XOF' })
      .select('id').single()
    if (acctErr) throw acctErr

    const { data: sp, error: spErr } = await db
      .from('spaces')
      .insert({ account_id: acct.id, name: 'Integration Test Space (expired)', slug: `it-exp-space-${ts}` })
      .select('id').single()
    if (spErr) throw spErr
    spaceId = sp.id

    const { data: gwCred, error: gwCredErr } = await db
      .from('gateway_credentials')
      .insert({
        space_id: spaceId,
        gateway: gatewayCode,
        credentials_encrypted: Buffer.from('fake-test-credentials'),
        currency: 'XOF',
      })
      .select('id').single()
    if (gwCredErr) throw gwCredErr
    gatewayCredentialId = gwCred.id

    const { data: off, error: offErr } = await db
      .from('offers')
      .insert({
        space_id: spaceId,
        title: 'Integration Test Offer (expired)',
        delivery_config: { type: 'manual' },
        base_price_amount: 100,
        base_price_currency: 'XOF',
        payment_mode: 'unique',
      })
      .select('id').single()
    if (offErr) throw offErr

    const { data: pl, error: plErr } = await db
      .from('payment_links')
      .insert({ offer_id: off.id, space_id: spaceId, title: 'Integration Test Link (expired)', slug: `it-exp-link-${ts}` })
      .select('id').single()
    if (plErr) throw plErr
    paymentLinkId = pl.id

    const { data: cust, error: custErr } = await db
      .from('customers')
      .insert({ space_id: spaceId, email: `buyer-exp-${ts}@integration.test` })
      .select('id').single()
    if (custErr) throw custErr

    const { data: sess, error: sessErr } = await db
      .from('checkout_sessions')
      .insert({
        payment_link_id: paymentLinkId,
        customer_id: cust.id,
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      })
      .select('id').single()
    if (sessErr) throw sessErr
    sessionId = sess.id
  })

  afterAll(async () => {
    if (!db) return
    if (gatewayCredentialId) {
      await db.from('transactions').delete().eq('gateway_credential_id', gatewayCredentialId)
    }
    if (sessionId) await db.from('checkout_sessions').delete().eq('id', sessionId)
    if (extraSessionIds.length) await db.from('checkout_sessions').delete().in('id', extraSessionIds)
    if (paymentLinkId) await db.from('payment_links').delete().eq('id', paymentLinkId)
    if (userId) await db.auth.admin.deleteUser(userId)
    if (gatewayCode) await db.from('gateways').delete().eq('code', gatewayCode)
  })

  /** Fresh customer + open session, so a test can move its session freely. */
  async function createSession(): Promise<string> {
    const tag = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    const { data: cust, error: custErr } = await db
      .from('customers')
      .insert({ space_id: spaceId, email: `buyer-${tag}@integration.test` })
      .select('id').single()
    if (custErr) throw custErr
    const { data: sess, error: sessErr } = await db
      .from('checkout_sessions')
      .insert({
        payment_link_id: paymentLinkId,
        customer_id: cust.id,
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      })
      .select('id').single()
    if (sessErr) throw sessErr
    extraSessionIds.push(sess.id)
    return sess.id
  }

  async function readSession(id: string): Promise<{ status: string; closed_at: string | null }> {
    const { data, error } = await db.from('checkout_sessions').select('status, closed_at').eq('id', id).single()
    expect(error).toBeNull()
    return data
  }

  async function setSessionStatus(id: string, status: string): Promise<void> {
    const { error } = await db.from('checkout_sessions').update({ status }).eq('id', id)
    if (error) throw error
  }

  async function createPendingTransaction(externalId: string, inSessionId: string = sessionId): Promise<string> {
    const { row } = await upsertTransaction({
      session_id: inSessionId,
      space_id: spaceId,
      external_id: externalId,
      gateway_credential_id: gatewayCredentialId,
      amount: 100,
      currency: 'XOF',
    })
    return row.id
  }

  async function readStatus(txId: string): Promise<string> {
    const { data, error } = await db.from('transactions').select('payment_status').eq('id', txId).single()
    expect(error).toBeNull()
    return data.payment_status
  }

  it('processing → expire: the real DB stores payment_status = expired', async () => {
    const txId = await createPendingTransaction(`exp-${Date.now()}`)
    expect(await writeTransactionStatus(txId, TransactionStatus.pending, 'start_processing')).toBe('processing')

    const result = await writeTransactionStatus(txId, TransactionStatus.processing, 'expire')

    expect(result).toBe(TransactionStatus.expired)
    expect(await readStatus(txId)).toBe('expired')
  })

  it('expired → late_webhook_succeeded: a late success still lands on succeeded', async () => {
    const txId = await createPendingTransaction(`exp-late-${Date.now()}`)
    await writeTransactionStatus(txId, TransactionStatus.pending, 'start_processing')
    expect(await writeTransactionStatus(txId, TransactionStatus.processing, 'expire')).toBe('expired')

    const result = await writeTransactionStatus(txId, TransactionStatus.expired, 'late_webhook_succeeded')

    expect(result).toBe(TransactionStatus.succeeded)
    expect(await readStatus(txId)).toBe('succeeded')
  })

  async function readRow(txId: string): Promise<{ payment_status: string; failure_reason: string | null }> {
    const { data, error } = await db
      .from('transactions')
      .select('payment_status, failure_reason')
      .eq('id', txId)
      .single()
    expect(error).toBeNull()
    return data
  }

  it('processing → payment_failed: payment_status and failure_reason written together', async () => {
    const txId = await createPendingTransaction(`fail-${Date.now()}`)
    await writeTransactionStatus(txId, TransactionStatus.pending, 'start_processing')

    const result = await writeTransactionStatus(txId, TransactionStatus.processing, 'payment_failed', {
      failureReason: FailureReason.insufficient_balance,
    })

    expect(result).toBe(TransactionStatus.failed)
    expect(await readRow(txId)).toEqual({ payment_status: 'failed', failure_reason: 'insufficient_balance' })
  })

  it('pending → payment_failed (skipping processing): same single write', async () => {
    const txId = await createPendingTransaction(`fail-direct-${Date.now()}`)

    const result = await writeTransactionStatus(txId, TransactionStatus.pending, 'payment_failed', {
      failureReason: FailureReason.user_cancelled,
    })

    expect(result).toBe(TransactionStatus.failed)
    expect(await readRow(txId)).toEqual({ payment_status: 'failed', failure_reason: 'user_cancelled' })
  })

  it('expired → late_webhook_failed: failure_reason written with the late status', async () => {
    const txId = await createPendingTransaction(`fail-late-${Date.now()}`)
    await writeTransactionStatus(txId, TransactionStatus.pending, 'start_processing')
    await writeTransactionStatus(txId, TransactionStatus.processing, 'expire')

    const result = await writeTransactionStatus(txId, TransactionStatus.expired, 'late_webhook_failed', {
      failureReason: FailureReason.operator_timeout,
    })

    expect(result).toBe(TransactionStatus.failed)
    expect(await readRow(txId)).toEqual({ payment_status: 'failed', failure_reason: 'operator_timeout' })
  })

  describe('verifyAndFetchStatus on an already-expired transaction', () => {
    beforeEach(() => {
      vi.mocked(Sentry.captureException).mockClear()
    })

    async function createExpiredTransaction(externalId: string): Promise<string> {
      const txId = await createPendingTransaction(externalId, await createSession())
      await writeTransactionStatus(txId, TransactionStatus.pending, 'start_processing')
      expect(await writeTransactionStatus(txId, TransactionStatus.processing, 'expire')).toBe('expired')
      return txId
    }

    it('gateway reports succeeded → late_webhook_succeeded: DB succeeded, no Sentry exception', async () => {
      const externalId = `exp-verify-ok-${Date.now()}`
      const txId = await createExpiredTransaction(externalId)
      const provider = { getTransactionStatus: async () => ({ status: 'succeeded' as const }) }

      const result = await verifyAndFetchStatus(externalId, provider, 0)

      expect({
        newStatus: result?.newStatus ?? null,
        sentryAlerts: vi.mocked(Sentry.captureException).mock.calls.length,
        dbStatus: (await readRow(txId)).payment_status,
      }).toEqual({ newStatus: 'succeeded', sentryAlerts: 0, dbStatus: 'succeeded' })
    })

    it('gateway reports failed → late_webhook_failed: DB failed with its reason, no Sentry exception', async () => {
      const externalId = `exp-verify-ko-${Date.now()}`
      const txId = await createExpiredTransaction(externalId)
      const provider = {
        getTransactionStatus: async () => ({ status: 'failed' as const, failureReason: FailureReason.insufficient_balance }),
      }

      const result = await verifyAndFetchStatus(externalId, provider, 0)

      expect({
        newStatus: result?.newStatus ?? null,
        sentryAlerts: vi.mocked(Sentry.captureException).mock.calls.length,
        db: await readRow(txId),
      }).toEqual({
        newStatus: 'failed',
        sentryAlerts: 0,
        db: { payment_status: 'failed', failure_reason: 'insufficient_balance' },
      })
    })
  })

  describe('checkout session follows the transaction (verifyAndFetchStatus)', () => {
    beforeEach(() => {
      vi.mocked(Sentry.captureException).mockClear()
    })

    const succeeded = { getTransactionStatus: async () => ({ status: 'succeeded' as const }) }

    it('success, session ouverte → payment_succeeded → reussie, closed_at set', async () => {
      const sess = await createSession()
      const externalId = `sess-ok-${Date.now()}`
      const txId = await createPendingTransaction(externalId, sess)
      await writeTransactionStatus(txId, TransactionStatus.pending, 'start_processing')

      const result = await verifyAndFetchStatus(externalId, succeeded, 0)
      const session = await readSession(sess)

      expect({ tx: result?.newStatus ?? null, session: session.status, closed: session.closed_at !== null })
        .toEqual({ tx: 'succeeded', session: 'reussie', closed: true })
    })

    it.each(['expiree', 'abandonnee'])(
      'late success, session %s → late_payment_succeeded → reussie',
      async (closedStatus) => {
        const sess = await createSession()
        const externalId = `sess-late-${closedStatus}-${Date.now()}`
        // The transaction must exist before the session closes (insert trigger
        // rejects attempts on a closed session).
        const txId = await createPendingTransaction(externalId, sess)
        await writeTransactionStatus(txId, TransactionStatus.pending, 'start_processing')
        await writeTransactionStatus(txId, TransactionStatus.processing, 'expire')
        await setSessionStatus(sess, closedStatus)

        const result = await verifyAndFetchStatus(externalId, succeeded, 0)
        const session = await readSession(sess)

        expect({ tx: result?.newStatus ?? null, session: session.status, closed: session.closed_at !== null, sentry: vi.mocked(Sentry.captureException).mock.calls.length })
          .toEqual({ tx: 'succeeded', session: 'reussie', closed: true, sentry: 0 })
      },
    )

    it('failed payment → no session transition, session stays ouverte for a retry', async () => {
      const sess = await createSession()
      const externalId = `sess-ko-${Date.now()}`
      const txId = await createPendingTransaction(externalId, sess)
      await writeTransactionStatus(txId, TransactionStatus.pending, 'start_processing')
      const failed = {
        getTransactionStatus: async () => ({ status: 'failed' as const, failureReason: FailureReason.insufficient_balance }),
      }

      const result = await verifyAndFetchStatus(externalId, failed, 0)
      const session = await readSession(sess)

      expect({ tx: result?.newStatus ?? null, session: session.status, closed_at: session.closed_at })
        .toEqual({ tx: 'failed', session: 'ouverte', closed_at: null })
    })
  })

  describe('redundant gateway status is a no-op', () => {
    it('processing in DB + gateway still processing → no write, no Sentry exception, no error', async () => {
      vi.mocked(Sentry.captureException).mockClear()
      const externalId = `noop-${Date.now()}`
      const txId = await createPendingTransaction(externalId, await createSession())
      await writeTransactionStatus(txId, TransactionStatus.pending, 'start_processing')
      const stillProcessing = { getTransactionStatus: async () => ({ status: 'processing' as const }) }

      const result = await verifyAndFetchStatus(externalId, stillProcessing, 0)

      expect({
        result,
        sentryAlerts: vi.mocked(Sentry.captureException).mock.calls.length,
        dbStatus: (await readRow(txId)).payment_status,
      }).toEqual({ result: { decision: 'verified_unchanged' }, sentryAlerts: 0, dbStatus: 'processing' })
    })
  })

  describe('closed-session guard (trigger) vs. replay of an existing transaction', () => {
    async function upsertInto(sess: string, externalId: string) {
      return upsertTransaction({
        session_id: sess,
        space_id: spaceId,
        external_id: externalId,
        gateway_credential_id: gatewayCredentialId,
        amount: 100,
        currency: 'XOF',
      })
    }

    it.each(['reussie', 'abandonnee', 'expiree'])(
      'GUARD: a genuinely new attempt (unseen external_id) on a %s session is still rejected',
      async (closedStatus) => {
        const sess = await createSession()
        await setSessionStatus(sess, closedStatus)

        await expect(upsertInto(sess, `guard-new-${closedStatus}-${Date.now()}`))
          .rejects.toMatchObject({ message: `cannot add a transaction to a ${closedStatus} checkout session` })

        const { data, error } = await db.from('transactions').select('id').eq('session_id', sess)
        expect(error).toBeNull()
        expect(data).toHaveLength(0)
      },
    )

    it.each(['reussie', 'abandonnee', 'expiree'])(
      'replay of an existing transaction on a %s session → created: false, no exception',
      async (closedStatus) => {
        const sess = await createSession()
        const externalId = `replay-${closedStatus}-${Date.now()}`
        const first = await upsertInto(sess, externalId)
        expect(first.created).toBe(true)
        await setSessionStatus(sess, closedStatus)

        const replay = await upsertInto(sess, externalId)

        expect({ created: replay.created, id: replay.row.id }).toEqual({ created: false, id: first.row.id })
      },
    )
  })
})

