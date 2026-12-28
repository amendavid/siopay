/**
 * Integration test — runs against a Supabase PREVIEW BRANCH only (.env.test.local;
 * test/integration-setup.ts refuses production). Run: npm run test:integration
 *
 * What only the real database can prove for single-call payments: the
 * reference constraint (0040), the FeexPay reference data (0041, 0042) as the
 * core reads them, and the reference written once.
 */
import { randomUUID } from 'node:crypto'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { createClient } from '@supabase/supabase-js'

import { loadGatewayStrategies, resolveCaptureStrategies } from '../capture-strategy'
import { insertSingleCallAttempt, recordGatewayReference } from '../idempotence'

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
      { external_id: '  ', initiation_mode: 'single_call' },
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
})
