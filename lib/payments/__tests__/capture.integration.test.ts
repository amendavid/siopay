/**
 * Integration test — runs against the real remote Supabase database.
 * Requires NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in .env.local.
 * Run explicitly: npm run test:integration
 *
 * Capture strategy (decisions of 9 Dec): capabilities, admin policy bounded
 * by the database, vendor preference, resolveCaptureStrategy, direct capture
 * (insert BEFORE capture, never retried, never on reopen), strategy frozen per
 * transaction, gateway-reported method. The gateway is simulated: a real
 * capture would ring a phone. Reference rows created here (test gateway,
 * methods, capabilities) are removed afterwards; the append-only policy audit
 * keeps the rows logged by these tests (tagged changed_by = 'integration-test').
 */
import { randomUUID } from 'node:crypto'
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest'
import { createClient } from '@supabase/supabase-js'

vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }))
import * as Sentry from '@sentry/nextjs'

import { resolveCaptureStrategy, resolveCaptureStrategies } from '../capture-strategy'
import { startNewAttempt, reopenPayment, AttemptNotRecordedError, CaptureRejectedError, InitiationRejectedError, InvalidPhoneError } from '../checkout-payment'
import { FedaPayApiError } from '../gateways/fedapay'
import { upsertTransaction } from '../idempotence'
import { verifyAndFetchStatus } from '../verify-transaction'
import type { DirectCaptureParams, GatewayRefusal, InitiateParams, NormalizedStatus, PaymentGateway } from '../gateway'
import { FailureReason } from '../types'

const SKIP = !process.env.NEXT_PUBLIC_SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY
const PAYMENT_TOKEN = 'tok_GUARD_capture_never_leaves'
const MONEY = { amount: 100, currency: 'XOF' }
const PHONE = { number: '+22966000001', country: 'BJ' }
// The same number, normalized from the country rules of migration 0038:
// dialing code removed, old 8-digit format completed with its prefix.
const NORMALIZED = { number: '0166000001', country: 'BJ' }

describe.skipIf(SKIP)('capture strategy — real DB, simulated gateway', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let db: any
  let userId: string
  let spaceId: string
  let gatewayCode: string
  let credentialId: string
  let paymentLinkId: string
  const sessionIds: string[] = []
  // Test payment methods: direct-capable, widget-only, a second direct-capable
  // one ("other"), and one without any capability at this gateway.
  const m = { direct: '', widgetOnly: '', other: '', noConf: '' }
  const code = { direct: '', widgetOnly: '', other: '' }

  // --- simulated gateway --------------------------------------------------
  let initiateCalls: InitiateParams[]
  let captureCalls: DirectCaptureParams[]
  let rowsAtCapture: number[]
  let captureError: Error | null
  let reported: NormalizedStatus
  let onInitiate: ((p: InitiateParams) => Promise<void>) | null
  let extSeq = 0
  const fake: PaymentGateway = {
    name: 'fake',
    publicKey: 'pk_test',
    async initiatePayment(params) {
      initiateCalls.push(params)
      await new Promise((r) => setTimeout(r, 50))
      if (onInitiate) await onInitiate(params)
      return { externalId: `cap-${Date.now()}-${++extSeq}`, paymentUrl: null, paymentToken: PAYMENT_TOKEN }
    },
    async captureDirect(params) {
      captureCalls.push(params)
      const { data } = await db.from('transactions').select('id').eq('external_id', params.externalId)
      rowsAtCapture.push(data.length)
      if (captureError) throw captureError
    },
    getTransactionStatus: async () => reported,
    normalizeFailureReason: () => FailureReason.unknown,
  }
  const deps = { loadGateway: async () => fake }

  beforeAll(async () => {
    db = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, {
      auth: { autoRefreshToken: false, persistSession: false },
    })
    const ts = Date.now()
    gatewayCode = `test_gw_cap_${ts}`
    const { error: gwErr } = await db.from('gateways').insert({ code: gatewayCode, name: 'Integration Test Gateway (capture)' })
    if (gwErr) throw gwErr
    // What the gateway can do (0040): required before any method strategy.
    const { error: gsErr } = await db.from('gateway_strategies').insert([
      { gateway_code: gatewayCode, strategy: 'direct', initiation_mode: 'create_then_capture' },
      { gateway_code: gatewayCode, strategy: 'widget', initiation_mode: 'create_then_capture' },
    ])
    if (gsErr) throw gsErr

    for (const key of Object.keys(m) as (keyof typeof m)[]) {
      const { data, error } = await db.from('payment_methods').insert({ name: `Test method ${key} ${ts}` }).select('id').single()
      if (error) throw error
      m[key] = data.id
    }
    code.direct = `d_${ts}`
    code.widgetOnly = `w_${ts}`
    code.other = `o_${ts}`
    const { error: gmErr } = await db.from('gateway_methods').insert([
      { gateway_code: gatewayCode, payment_method_id: m.direct, gateway_method_code: code.direct },
      { gateway_code: gatewayCode, payment_method_id: m.widgetOnly, gateway_method_code: code.widgetOnly },
      { gateway_code: gatewayCode, payment_method_id: m.other, gateway_method_code: code.other },
    ])
    if (gmErr) throw gmErr
    const { error: stErr } = await db.from('gateway_method_strategies').insert([
      { gateway_code: gatewayCode, payment_method_id: m.direct, strategy: 'direct' },
      { gateway_code: gatewayCode, payment_method_id: m.direct, strategy: 'widget' },
      { gateway_code: gatewayCode, payment_method_id: m.widgetOnly, strategy: 'widget' },
      { gateway_code: gatewayCode, payment_method_id: m.other, strategy: 'direct' },
      { gateway_code: gatewayCode, payment_method_id: m.other, strategy: 'widget' },
    ])
    if (stErr) throw stErr

    const { data: authData, error: authErr } = await db.auth.admin.createUser({
      email: `test-cap-${ts}@siopay-integration.test`,
      password: 'unused-test-password',
      email_confirm: true,
    })
    if (authErr) throw authErr
    userId = authData.user.id
    const { data: acct } = await db.from('accounts').insert({ user_id: userId, currency_zone: 'XOF', display_currency: 'XOF' }).select('id').single()
    const { data: sp } = await db.from('spaces').insert({ account_id: acct.id, name: 'Space (capture)', slug: `it-cap-space-${ts}` }).select('id').single()
    spaceId = sp.id
    const { data: cred, error: credErr } = await db
      .from('gateway_credentials')
      .insert({ space_id: spaceId, gateway: gatewayCode, credentials_encrypted: Buffer.from('fake'), currency: 'XOF', is_default: true })
      .select('id').single()
    if (credErr) throw credErr
    credentialId = cred.id
    const { data: off } = await db
      .from('offers')
      .insert({ space_id: spaceId, title: 'Offer (capture)', delivery_config: { type: 'manual' }, base_price_amount: 100, base_price_currency: 'XOF', payment_mode: 'unique' })
      .select('id').single()
    const { data: pl } = await db.from('payment_links').insert({ offer_id: off.id, space_id: spaceId, title: 'Link (capture)', slug: `it-cap-link-${ts}` }).select('id').single()
    paymentLinkId = pl.id
  })

  afterAll(async () => {
    if (!db) return
    if (credentialId) await db.from('transactions').delete().eq('gateway_credential_id', credentialId)
    if (sessionIds.length) await db.from('checkout_sessions').delete().in('id', sessionIds)
    if (paymentLinkId) await db.from('payment_links').delete().eq('id', paymentLinkId)
    if (userId) await db.auth.admin.deleteUser(userId) // cascades space → preferences, credential
    if (gatewayCode) {
      await db.from('gateway_method_policies').delete().eq('gateway_code', gatewayCode)
      await db.from('gateway_methods').delete().eq('gateway_code', gatewayCode) // cascades strategies
      await db.from('gateways').delete().eq('code', gatewayCode)
    }
    const ids = Object.values(m).filter(Boolean)
    if (ids.length) await db.from('payment_methods').delete().in('id', ids)
  })

  let consoleSpies: ReturnType<typeof vi.spyOn>[] = []
  beforeEach(async () => {
    initiateCalls = []
    captureCalls = []
    rowsAtCapture = []
    captureError = null
    onInitiate = null
    reported = { status: 'processing', money: MONEY }
    vi.mocked(Sentry.captureException).mockClear()
    vi.mocked(Sentry.captureMessage).mockClear()
    consoleSpies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((s) => vi.spyOn(console, s))
    // Baseline: both direct-capable methods in direct, enabled; no vendor preference.
    await setPolicy(m.direct, { strategy: 'direct', is_enabled: true, allow_vendor_preference: false })
    await setPolicy(m.other, { strategy: 'direct', is_enabled: true, allow_vendor_preference: false })
    await db.from('gateway_method_policies').delete().eq('gateway_code', gatewayCode).eq('payment_method_id', m.widgetOnly)
    await db.from('space_gateway_method_preferences').delete().eq('space_id', spaceId)
  })
  afterEach(() => consoleSpies.forEach((s) => s.mockRestore()))

  async function setPolicy(
    paymentMethodId: string,
    values: { strategy?: string; is_enabled?: boolean; allow_vendor_preference?: boolean; changed_by?: string; change_reason?: string },
  ) {
    // Explicit update-then-insert, like the admin would: an upsert goes through
    // a speculative INSERT, which would fire the audit trigger as an insert.
    const changes = { changed_by: 'integration-test', ...values }
    const { data, error } = await db
      .from('gateway_method_policies')
      .update(changes)
      .eq('gateway_code', gatewayCode)
      .eq('payment_method_id', paymentMethodId)
      .select('id')
    if (error) throw error
    if (data.length > 0) return
    const { error: insertError } = await db
      .from('gateway_method_policies')
      .insert({ gateway_code: gatewayCode, payment_method_id: paymentMethodId, strategy: 'widget', ...changes })
    if (insertError) throw insertError
  }

  async function openSession(opts: { isTest?: boolean } = {}): Promise<string> {
    const tag = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    const { data: cust } = await db.from('customers').insert({ space_id: spaceId, email: `b-${tag}@integration.test` }).select('id').single()
    const { data: sess, error } = await db
      .from('checkout_sessions')
      .insert({ payment_link_id: paymentLinkId, customer_id: cust.id, expires_at: new Date(Date.now() + 3_600_000).toISOString(), is_test: opts.isTest ?? false })
      .select('id').single()
    if (error) throw error
    sessionIds.push(sess.id)
    return sess.id
  }

  async function rows(sessionId: string) {
    const { data } = await db
      .from('transactions')
      .select('id, external_id, payment_status, capture_strategy, payment_method_id, reported_payment_method_raw, reported_payment_method_id, created_at')
      .eq('session_id', sessionId)
      .order('created_at')
    return data
  }

  const direct = (paymentMethodId: string) => ({ paymentMethodId, phone: PHONE })

  function emitted(...extra: unknown[]): string {
    return JSON.stringify([
      vi.mocked(Sentry.captureException).mock.calls.map(([e, c]) => [String(e), c]),
      vi.mocked(Sentry.captureMessage).mock.calls,
      consoleSpies.map((s) => s.mock.calls),
      ...extra,
    ])
  }

  // -------------------------------------------------------------------------
  describe('resolveCaptureStrategy', () => {
    it('admin policy direct → direct, with the gateway identifier', async () => {
      expect(await resolveCaptureStrategy(gatewayCode, m.direct, spaceId)).toEqual({ strategy: 'direct', gatewayMethodCode: code.direct })
    })

    it('admin policy widget on a direct-capable method → widget', async () => {
      await setPolicy(m.direct, { strategy: 'widget' })
      expect(await resolveCaptureStrategy(gatewayCode, m.direct, spaceId)).toEqual({ strategy: 'widget', gatewayMethodCode: code.direct })
    })

    it('method disabled → widget (disabling only blocks direct capture)', async () => {
      await setPolicy(m.direct, { is_enabled: false })
      expect((await resolveCaptureStrategy(gatewayCode, m.direct, spaceId)).strategy).toBe('widget')
    })

    it('direct on a method without the direct capability is refused BY THE DATABASE (policy and vendor preference)', async () => {
      await expect(setPolicy(m.widgetOnly, { strategy: 'direct' })).rejects.toMatchObject({ code: '23503' })
      const { error } = await db
        .from('space_gateway_method_preferences')
        .insert({ space_id: spaceId, gateway_code: gatewayCode, payment_method_id: m.widgetOnly, strategy: 'direct' })
      expect(error).toMatchObject({ code: '23503' })
    })

    it('vendor preference ignored unless the admin policy allows it, then applied', async () => {
      const { error } = await db
        .from('space_gateway_method_preferences')
        .insert({ space_id: spaceId, gateway_code: gatewayCode, payment_method_id: m.direct, strategy: 'widget' })
      if (error) throw error

      expect((await resolveCaptureStrategy(gatewayCode, m.direct, spaceId)).strategy).toBe('direct')
      await setPolicy(m.direct, { allow_vendor_preference: true })
      expect((await resolveCaptureStrategy(gatewayCode, m.direct, spaceId)).strategy).toBe('widget')
    })

    it('methods come back in an explicit, stable order (gateway identifier), whatever the request order (decision of 23 Dec)', async () => {
      // Inserted d, w, o; requested in reverse — the answer follows the identifiers.
      const resolved = await resolveCaptureStrategies(gatewayCode, spaceId, { paymentMethodIds: [m.other, m.widgetOnly, m.direct] })
      const expected = [code.direct, code.other, code.widgetOnly].sort()
      expect(resolved.map((r) => r.gatewayMethodCode)).toEqual(expected)
      const again = await resolveCaptureStrategies(gatewayCode, spaceId, { paymentMethodIds: [m.direct, m.widgetOnly, m.other] })
      expect(again.map((r) => r.gatewayMethodCode)).toEqual(expected)
    })

    it('no configuration → widget (no capability at all, or capability without policy)', async () => {
      expect(await resolveCaptureStrategy(gatewayCode, m.noConf, spaceId)).toEqual({ strategy: 'widget', gatewayMethodCode: null })
      expect(await resolveCaptureStrategy(gatewayCode, m.widgetOnly, spaceId)).toEqual({ strategy: 'widget', gatewayMethodCode: code.widgetOnly })
    })
  })

  // -------------------------------------------------------------------------
  describe('admin policy audit (trigger)', () => {
    it('logs who, when, before and after, with an optional reason; who/reason never reused by the next change', async () => {
      await setPolicy(m.other, { strategy: 'widget', changed_by: 'admin@siopay.test', change_reason: 'Panne opérateur' })
      await setPolicy(m.other, { is_enabled: false, changed_by: '' })

      const { data: logs } = await db
        .from('gateway_method_policy_changes')
        .select('operation, old_strategy, new_strategy, old_is_enabled, new_is_enabled, changed_by, change_reason, changed_at')
        .eq('gateway_code', gatewayCode)
        .eq('payment_method_id', m.other)
        .order('changed_at', { ascending: false })
        .limit(2)
      expect(logs[1]).toMatchObject({ operation: 'update', old_strategy: 'direct', new_strategy: 'widget', changed_by: 'admin@siopay.test', change_reason: 'Panne opérateur' })
      expect(logs[0]).toMatchObject({ operation: 'update', old_is_enabled: true, new_is_enabled: false, change_reason: null })
      expect(logs[0].changed_by).not.toBe('admin@siopay.test')
      expect(logs[0].changed_at).toEqual(expect.any(String))

      const { data: policy } = await db.from('gateway_method_policies').select('changed_by, change_reason').eq('gateway_code', gatewayCode).eq('payment_method_id', m.other).single()
      expect(policy).toEqual({ changed_by: null, change_reason: null })
    })
  })

  // -------------------------------------------------------------------------
  describe('direct capture', () => {
    it('row inserted BEFORE the capture, capture once with the in-memory token, answer awaitingConfirmation', async () => {
      const sess = await openSession()

      const result = await startNewAttempt(sess, randomUUID(), deps, direct(m.direct))

      expect(result).toEqual({ kind: 'awaiting_confirmation' })
      expect(captureCalls).toHaveLength(1)
      expect(rowsAtCapture).toEqual([1])
      const [row] = await rows(sess)
      expect(captureCalls[0]).toEqual({ externalId: row.external_id, paymentToken: PAYMENT_TOKEN, gatewayMethodCode: code.direct, phone: NORMALIZED })
      expect(row).toMatchObject({ capture_strategy: 'direct', payment_method_id: m.direct, payment_status: 'pending' })
      expect(initiateCalls[0].customer.phone).toEqual(NORMALIZED)
      expect(emitted(result)).not.toContain(PAYMENT_TOKEN)
    })

    it('clear refusal (gateway 4xx) → CaptureRejectedError: nothing was sent, a new attempt is possible at once', async () => {
      const sess = await openSession()
      captureError = new FedaPayApiError('FedaPay POST /transactions/x failed: HTTP 422', 422, ['phone_number'])

      const err = await startNewAttempt(sess, randomUUID(), deps, direct(m.direct)).catch((e: unknown) => e)

      expect(err).toBeInstanceOf(CaptureRejectedError)
      expect(captureCalls).toHaveLength(1)
      const [row] = await rows(sess)
      expect(row).toMatchObject({ payment_status: 'pending', capture_strategy: 'direct' })
      expect(Sentry.captureException).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ extra: expect.objectContaining({ transactionId: row.id, externalId: row.external_id, outcome: 'rejected' }) }),
      )
      expect(emitted(err, String(err))).not.toContain(PAYMENT_TOKEN)

      captureError = null
      expect(await startNewAttempt(sess, randomUUID(), deps, direct(m.direct))).toEqual({ kind: 'awaiting_confirmation' })
      expect(captureCalls).toHaveLength(2)
    })

    // --- refusal made visible (decisions of 21 Dec) -------------------------
    const REFUSAL: GatewayRefusal = {
      httpStatus: 422,
      code: 'invalid_phone',
      message: 'Le numéro 0166000001 est invalide',
      fields: [{ name: 'phone_number', messages: ['Le numéro 0166000001 est invalide'] }],
    }
    const refused = () => new FedaPayApiError('FedaPay POST /transactions/x failed: HTTP 422', 422, ['phone_number'], REFUSAL)
    const refusalLogs = () =>
      consoleSpies
        .flatMap((spy) => spy.mock.calls)
        .map(([line]) => String(line))
        .filter((line) => line.includes('request_refused'))
        .map((line) => JSON.parse(line))

    it('clear capture refusal → one structured server log: HTTP status, gateway code, field NAMES, our id and external_id — never the phone, the message or the token', async () => {
      const sess = await openSession()
      captureError = refused()

      await startNewAttempt(sess, randomUUID(), deps, direct(m.direct)).catch(() => undefined)

      const [row] = await rows(sess)
      expect(refusalLogs()).toEqual([
        { event: 'gateway_anomaly', anomaly: 'request_refused', gateway: gatewayCode, method: code.direct, httpStatus: 422, gatewayErrorCode: 'invalid_phone', fields: ['phone_number'], transactionId: row.id, externalId: row.external_id, sessionId: sess },
      ])
      const everything = emitted()
      for (const leaked of ['0166000001', '66000001', 'est invalide', PAYMENT_TOKEN]) expect(everything).not.toContain(leaked)
    })

    it('real checkout session → the refusal is NOT exposed (no diagnostic on the error)', async () => {
      const sess = await openSession()
      captureError = refused()
      const err = (await startNewAttempt(sess, randomUUID(), deps, direct(m.direct)).catch((e: unknown) => e)) as CaptureRejectedError
      expect(err).toBeInstanceOf(CaptureRejectedError)
      expect(err.testDiagnostic).toBeNull()
    })

    it('TEST session (is_test) → the masked refusal travels with the error, for the test page only', async () => {
      const sess = await openSession({ isTest: true })
      captureError = refused()
      const err = (await startNewAttempt(sess, randomUUID(), deps, direct(m.direct)).catch((e: unknown) => e)) as CaptureRejectedError
      expect(err.testDiagnostic).toEqual(REFUSAL)
      expect(JSON.stringify(err)).not.toContain('est invalide')
    })

    it('creation refused (4xx) → InitiationRejectedError, no row, the same log (no external_id yet); diagnostic for a test session only', async () => {
      const real = await openSession()
      const test = await openSession({ isTest: true })
      onInitiate = async () => {
        throw refused()
      }

      const errReal = (await startNewAttempt(real, randomUUID(), deps, direct(m.direct)).catch((e: unknown) => e)) as InitiationRejectedError
      const errTest = (await startNewAttempt(test, randomUUID(), deps, direct(m.direct)).catch((e: unknown) => e)) as InitiationRejectedError

      expect(errReal).toBeInstanceOf(InitiationRejectedError)
      expect(errReal.testDiagnostic).toBeNull()
      expect(errTest.testDiagnostic).toEqual(REFUSAL)
      expect(await rows(real)).toHaveLength(0)
      expect(captureCalls).toHaveLength(0)
      expect(refusalLogs()).toEqual([
        expect.objectContaining({ gateway: gatewayCode, method: code.direct, httpStatus: 422, gatewayErrorCode: 'invalid_phone', fields: ['phone_number'], externalId: null, sessionId: real }),
        expect.objectContaining({ externalId: null, sessionId: test }),
      ])
      expect(emitted()).not.toContain('est invalide')
    })

    // --- phone normalization (decision of 21 Dec, rules from migration 0038) -
    it.each([
      ['old 8-digit format → country prefix added', { number: '66000001', country: 'BJ' }],
      ['10 digits already prefixed → unchanged', { number: '0166000001', country: 'BJ' }],
      ['typed with the dialing code', { number: '+2290166000001', country: 'BJ' }],
    ])('%s, before ANY gateway call', async (_label, phone) => {
      const sess = await openSession()
      await startNewAttempt(sess, randomUUID(), deps, { paymentMethodId: m.direct, phone })
      expect(initiateCalls[0].customer.phone).toEqual(NORMALIZED)
      expect(captureCalls[0].phone).toEqual(NORMALIZED)
    })

    it('gateway noted as NOT taking the national prefix in direct collection → prefix removed just before the calls', async () => {
      await db.from('gateways').update({ direct_phone_keeps_national_prefix: false }).eq('code', gatewayCode)
      try {
        const sess = await openSession()
        await startNewAttempt(sess, randomUUID(), deps, { paymentMethodId: m.direct, phone: { number: '0166000001', country: 'BJ' } })
        expect(captureCalls[0].phone).toEqual({ number: '66000001', country: 'BJ' })
        expect(initiateCalls[0].customer.phone).toEqual({ number: '66000001', country: 'BJ' })
      } finally {
        await db.from('gateways').update({ direct_phone_keeps_national_prefix: true }).eq('code', gatewayCode)
      }
    })

    it('number that cannot match the country rules → InvalidPhoneError before any gateway call', async () => {
      const sess = await openSession()
      const err = await startNewAttempt(sess, randomUUID(), deps, { paymentMethodId: m.direct, phone: { number: '016600000', country: 'BJ' } }).catch((e: unknown) => e)
      expect(err).toBeInstanceOf(InvalidPhoneError)
      expect(initiateCalls).toHaveLength(0)
    })

    it.each([
      ['timeout', () => new DOMException('The operation was aborted due to timeout', 'TimeoutError')],
      ['network error', () => new TypeError('fetch failed')],
      ['gateway 5xx', () => new FedaPayApiError('FedaPay POST /transactions/x failed: HTTP 503', 503)],
      ['unreadable response', () => new SyntaxError('Unexpected token < in JSON')],
    ])('uncertain outcome (%s) → "check your phone", attempt pending, never captured again', async (_label, makeError) => {
      const sess = await openSession()
      captureError = makeError()

      const result = await startNewAttempt(sess, randomUUID(), deps, direct(m.direct))

      expect(result).toEqual({ kind: 'awaiting_confirmation' })
      const [row] = await rows(sess)
      expect(row).toMatchObject({ payment_status: 'pending', capture_strategy: 'direct' })
      expect(await reopenPayment(sess, deps)).toEqual({ kind: 'awaiting_confirmation' })
      expect(captureCalls).toHaveLength(1)
      expect(Sentry.captureException).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ level: 'warning', extra: expect.objectContaining({ transactionId: row.id, externalId: row.external_id, outcome: 'uncertain' }) }),
      )
      expect(emitted(result)).not.toContain(PAYMENT_TOKEN)
    })

    it.each([
      ['phone missing', { paymentMethodId: 'DIRECT' }],
      ['number malformed', { paymentMethodId: 'DIRECT', phone: { number: '66-00-00', country: 'BJ' } }],
      ['country unknown to our reference data', { paymentMethodId: 'DIRECT', phone: { number: '+33612345678', country: 'FR' } }],
      ['country not a code', { paymentMethodId: 'DIRECT', phone: { number: '+22966000001', country: 'Benin' } }],
    ])('direct capture with %s → InvalidPhoneError before any gateway call', async (_label, choice) => {
      const sess = await openSession()

      const err = await startNewAttempt(sess, randomUUID(), deps, { ...choice, paymentMethodId: m.direct }).catch((e: unknown) => e)

      expect(err).toBeInstanceOf(InvalidPhoneError)
      expect(initiateCalls).toHaveLength(0)
      expect(captureCalls).toHaveLength(0)
      expect(await rows(sess)).toEqual([])
    })

    it('the widget requires neither phone nor country (method resolved to widget, no phone given)', async () => {
      await setPolicy(m.direct, { strategy: 'widget' })
      const sess = await openSession()
      expect(await startNewAttempt(sess, randomUUID(), deps, { paymentMethodId: m.direct })).toMatchObject({ kind: 'widget' })
      expect(initiateCalls[0].customer.phone).toBeUndefined()
    })

    it('insert fails (session closed meanwhile) → the capture is NEVER sent', async () => {
      const sess = await openSession()
      onInitiate = async () => {
        await db.from('checkout_sessions').update({ status: 'expiree' }).eq('id', sess)
      }

      await expect(startNewAttempt(sess, randomUUID(), deps, direct(m.direct))).rejects.toBeInstanceOf(AttemptNotRecordedError)
      expect(captureCalls).toHaveLength(0)
    })

    it('double click, same instance → one creation, one capture', async () => {
      const sess = await openSession()
      const key = randomUUID()

      const [a, b] = await Promise.all([startNewAttempt(sess, key, deps, direct(m.direct)), startNewAttempt(sess, key, deps, direct(m.direct))])

      expect([a, b]).toEqual([{ kind: 'awaiting_confirmation' }, { kind: 'awaiting_confirmation' }])
      expect(initiateCalls).toHaveLength(1)
      expect(captureCalls).toHaveLength(1)
    })

    it('double click, two instances → the loser fails its insert and never captures', async () => {
      const sess = await openSession()
      const key = randomUUID()
      onInitiate = async () => {
        await upsertTransaction({ session_id: sess, space_id: spaceId, external_id: `winner-${Date.now()}`, gateway_credential_id: credentialId, amount: 100, currency: 'XOF', attempt_key: key, capture_strategy: 'direct' })
      }

      const result = await startNewAttempt(sess, key, deps, direct(m.direct))

      expect(result).toEqual({ kind: 'awaiting_confirmation' })
      expect(captureCalls).toHaveLength(0)
    })

    it('reopening a direct attempt never captures again', async () => {
      const sess = await openSession()
      await startNewAttempt(sess, randomUUID(), deps, direct(m.direct))

      expect(await reopenPayment(sess, deps)).toEqual({ kind: 'awaiting_confirmation' })
      expect(captureCalls).toHaveLength(1)
    })

    it('hot switch: an attempt created in direct stays direct after the policy moves to widget; the next attempt is widget', async () => {
      const sess = await openSession()
      await startNewAttempt(sess, randomUUID(), deps, direct(m.direct))
      await setPolicy(m.direct, { strategy: 'widget', change_reason: 'test bascule à chaud' })

      expect(await reopenPayment(sess, deps)).toEqual({ kind: 'awaiting_confirmation' })
      const next = await startNewAttempt(sess, randomUUID(), deps, direct(m.direct))

      expect(next).toMatchObject({ kind: 'widget' })
      expect(captureCalls).toHaveLength(1)
      expect((await rows(sess)).map((r: { capture_strategy: string }) => r.capture_strategy)).toEqual(['direct', 'widget'])
    })

    it('disabled method → widget, no capture; the initiated method is still recorded', async () => {
      await setPolicy(m.direct, { is_enabled: false })
      const sess = await openSession()

      const result = await startNewAttempt(sess, randomUUID(), deps, direct(m.direct))

      expect(result).toMatchObject({ kind: 'widget' })
      expect(captureCalls).toHaveLength(0)
      expect((await rows(sess))[0]).toMatchObject({ capture_strategy: 'widget', payment_method_id: m.direct })
    })

    it('no method chosen → widget, strategy frozen as widget', async () => {
      const sess = await openSession()
      expect(await startNewAttempt(sess, randomUUID(), deps)).toMatchObject({ kind: 'widget' })
      expect((await rows(sess))[0]).toMatchObject({ capture_strategy: 'widget', payment_method_id: null })
    })
  })

  // -------------------------------------------------------------------------
  describe('method reported by the gateway (informational, never validates)', () => {
    async function attemptWith(paymentMethodId: string | null) {
      const sess = await openSession()
      const externalId = `rep-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
      const { row } = await upsertTransaction({ session_id: sess, space_id: spaceId, external_id: externalId, gateway_credential_id: credentialId, amount: 100, currency: 'XOF' })
      if (paymentMethodId) await db.from('transactions').update({ payment_method_id: paymentMethodId }).eq('id', row.id)
      return { sess, externalId, id: row.id }
    }
    const provider = (status: NormalizedStatus) => ({ getTransactionStatus: async () => status })

    it('known identifier → raw text stored and resolved to our method', async () => {
      const a = await attemptWith(m.direct)
      await verifyAndFetchStatus(a.externalId, provider({ status: 'processing', money: MONEY, reportedMethod: code.direct }), 0)
      expect((await rows(a.sess))[0]).toMatchObject({ reported_payment_method_raw: code.direct, reported_payment_method_id: m.direct })
    })

    it('unknown identifier → raw text only + Sentry warning (gateway, identifier, our id), never an error', async () => {
      const a = await attemptWith(m.direct)
      const result = await verifyAndFetchStatus(a.externalId, provider({ status: 'processing', money: MONEY, reportedMethod: 'brand_new_mode' }), 0)

      expect(result?.newStatus).toBe('processing')
      expect((await rows(a.sess))[0]).toMatchObject({ reported_payment_method_raw: 'brand_new_mode', reported_payment_method_id: null })
      expect(Sentry.captureMessage).toHaveBeenCalledWith(expect.any(String), {
        level: 'warning',
        extra: { gateway: gatewayCode, identifier: 'brand_new_mode', transactionId: a.id },
      })
    })

    it('nothing reported → nothing stored', async () => {
      const a = await attemptWith(m.direct)
      await verifyAndFetchStatus(a.externalId, provider({ status: 'processing', money: MONEY }), 0)
      expect((await rows(a.sess))[0]).toMatchObject({ reported_payment_method_raw: null, reported_payment_method_id: null })
    })

    it('paid with another method than the one initiated → payment validated; initiated method unchanged', async () => {
      const a = await attemptWith(m.direct)
      const result = await verifyAndFetchStatus(a.externalId, provider({ status: 'succeeded', money: MONEY, reportedMethod: code.other }), 0)

      expect(result?.newStatus).toBe('succeeded')
      expect((await rows(a.sess))[0]).toMatchObject({
        payment_status: 'succeeded',
        payment_method_id: m.direct,
        reported_payment_method_raw: code.other,
        reported_payment_method_id: m.other,
      })
    })
  })
})
