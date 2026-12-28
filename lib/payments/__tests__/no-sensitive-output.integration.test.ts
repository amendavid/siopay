/**
 * Integration test — runs against a Supabase PREVIEW BRANCH only (.env.test.local;
 * test/integration-setup.ts refuses production). Run: npm run test:integration
 *
 * Audit of 22 Dec (S4 criterion "no sensitive data in clear in the logs"): a
 * complete journey — direct capture refused then accepted, webhook carrying
 * the buyer's data, polling with a failing GET, an unexpected error — and NOT
 * ONE output (console, Sentry, HTTP answers, webhook_decision lines) may
 * contain a phone number, an e-mail, a name, an IP, a key, a token or a
 * gateway payload. Simulated gateway; the GUARD values exist only here.
 */
import { randomUUID } from 'node:crypto'
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest'
import { createClient } from '@supabase/supabase-js'

vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }))
import * as Sentry from '@sentry/nextjs'

import { startNewAttempt } from '../checkout-payment'
import { paymentErrorResponse, paymentResponse } from '../checkout-response'
import { handleGatewayWebhook } from '../webhook'
import { logWebhookDecision } from '../webhook-journal'
import { registerWebhookSchema } from '../webhook-schemas'
import { fedapayWebhookSchema } from '../gateways/fedapay/webhook'
import { FedaPayApiError } from '../gateways/fedapay'
import { pollAttempt } from '../polling'
import type { PaymentGateway } from '../gateway'
import { FailureReason } from '../types'
import { safeError } from '@/lib/observability/safe-error'

const SKIP = !process.env.NEXT_PUBLIC_SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY

// Sensitive values of this test only — none may reach any output.
const PHONE = '0199887766'
const EMAIL = 'guard-pii@example.test'
const FIRSTNAME = 'GUARDfirstname'
const TOKEN = 'tok_GUARD_payment_token'
const SECRET = 'sk_live_GUARD_secret'
const IP = '10.77.66.55'
const SENSITIVE = [PHONE, PHONE.slice(-8), EMAIL, FIRSTNAME, TOKEN, SECRET, IP, 'paid_customer']

describe.skipIf(SKIP)('no sensitive data in any output — complete journey (audit of 22 Dec)', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let db: any
  let userId: string
  let spaceId: string
  let gatewayCode: string
  let credentialId: string
  let paymentLinkId: string
  let methodId: string
  const sessionIds: string[] = []
  const httpBodies: string[] = []

  let captureMode: 'refuse' | 'accept' = 'refuse'
  let statusMode: 'throw' | 'failed' = 'throw'
  let seq = 0
  const fake: PaymentGateway = {
    name: 'fake',
    publicKey: 'pk_test_public',
    async initiatePayment() {
      return { externalId: String(800_000_000 + ++seq), paymentUrl: `https://pay.example/${TOKEN}`, paymentToken: TOKEN }
    },
    async captureDirect() {
      if (captureMode === 'refuse') {
        throw new FedaPayApiError('FedaPay POST /mtn_open failed: HTTP 422', 422, ['phone_number'], {
          httpStatus: 422,
          code: null,
          message: `Numéro ${PHONE} refusé pour ${EMAIL}`,
          fields: [{ name: 'phone_number', messages: [`${PHONE} invalide`] }],
        })
      }
    },
    async getTransactionStatus() {
      if (statusMode === 'throw') throw new Error(`gateway down while checking ${PHONE} / ${EMAIL} with ${SECRET}`)
      return { status: 'failed', money: { amount: 100, currency: 'XOF' }, failureReason: FailureReason.insufficient_balance }
    },
    normalizeFailureReason: () => FailureReason.unknown,
  }
  const deps = { loadGateway: async () => fake }

  beforeAll(async () => {
    db = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, {
      auth: { autoRefreshToken: false, persistSession: false },
    })
    const ts = Date.now()
    gatewayCode = `test_gw_pii_${ts}`
    if ((await db.from('gateways').insert({ code: gatewayCode, name: 'Integration Test Gateway (pii)' })).error) throw new Error('gateway')
    // What the gateway can do (0040): required before any method strategy.
    const { error: gsErr } = await db.from('gateway_strategies').insert([
      { gateway_code: gatewayCode, strategy: 'direct', initiation_mode: 'create_then_capture' },
      { gateway_code: gatewayCode, strategy: 'widget', initiation_mode: 'create_then_capture' },
    ])
    if (gsErr) throw gsErr
    registerWebhookSchema(gatewayCode, fedapayWebhookSchema)
    const { data: pm } = await db.from('payment_methods').insert({ name: `Test method pii ${ts}`, country_code: 'BJ' }).select('id').single()
    methodId = pm.id
    await db.from('gateway_methods').insert({ gateway_code: gatewayCode, payment_method_id: methodId, gateway_method_code: `pii_${ts}` })
    await db.from('gateway_method_strategies').insert({ gateway_code: gatewayCode, payment_method_id: methodId, strategy: 'direct' })
    await db.from('gateway_method_policies').insert({ gateway_code: gatewayCode, payment_method_id: methodId, strategy: 'direct', is_enabled: true, changed_by: 'integration-test' })
    const { data: authData, error: authErr } = await db.auth.admin.createUser({ email: `test-pii-${ts}@siopay-integration.test`, password: 'unused-test-password', email_confirm: true })
    if (authErr) throw authErr
    userId = authData.user.id
    const { data: acct } = await db.from('accounts').insert({ user_id: userId, currency_zone: 'XOF', display_currency: 'XOF' }).select('id').single()
    const { data: sp } = await db.from('spaces').insert({ account_id: acct.id, name: 'Space (pii)', slug: `it-pii-space-${ts}` }).select('id').single()
    spaceId = sp.id
    const { data: cred } = await db
      .from('gateway_credentials')
      .insert({ space_id: spaceId, gateway: gatewayCode, credentials_encrypted: Buffer.from('fake'), currency: 'XOF', is_default: true })
      .select('id').single()
    credentialId = cred.id
    const { data: off } = await db
      .from('offers')
      .insert({ space_id: spaceId, title: 'Offer (pii)', delivery_config: { type: 'manual' }, base_price_amount: 100, base_price_currency: 'XOF', payment_mode: 'unique' })
      .select('id').single()
    const { data: pl } = await db.from('payment_links').insert({ offer_id: off.id, space_id: spaceId, title: 'Link (pii)', slug: `it-pii-link-${ts}` }).select('id').single()
    paymentLinkId = pl.id
  })

  afterAll(async () => {
    if (!db) return
    if (credentialId) await db.from('transactions').delete().eq('gateway_credential_id', credentialId)
    if (sessionIds.length) await db.from('checkout_sessions').delete().in('id', sessionIds)
    if (paymentLinkId) await db.from('payment_links').delete().eq('id', paymentLinkId)
    if (userId) await db.auth.admin.deleteUser(userId)
    if (gatewayCode) {
      await db.from('gateway_method_policies').delete().eq('gateway_code', gatewayCode)
      await db.from('gateway_methods').delete().eq('gateway_code', gatewayCode)
      await db.from('gateways').delete().eq('code', gatewayCode)
    }
    if (methodId) await db.from('payment_methods').delete().eq('id', methodId)
  })

  async function body(res: Response) {
    const text = await res.text()
    httpBodies.push(text)
    return text
  }

  it('capture, webhook, polling and errors leave no phone, e-mail, name, IP, key, token nor payload anywhere', async () => {
    const consoleSpies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}))
    try {
      const { data: cust } = await db.from('customers').insert({ space_id: spaceId, email: EMAIL, phone: PHONE }).select('id').single()
      const { data: sess } = await db
        .from('checkout_sessions')
        .insert({ payment_link_id: paymentLinkId, customer_id: cust.id, expires_at: new Date(Date.now() + 3_600_000).toISOString() })
        .select('id').single()
      sessionIds.push(sess.id)
      const choice = { paymentMethodId: methodId, phone: { number: PHONE, country: 'BJ' } }

      // 1. Direct capture clearly refused (the gateway's words quote the buyer).
      captureMode = 'refuse'
      await body(paymentErrorResponse(await startNewAttempt(sess.id, randomUUID(), deps, choice).catch((e: unknown) => e)))
      // 2. Direct capture accepted.
      captureMode = 'accept'
      await body(paymentResponse(await startNewAttempt(sess.id, randomUUID(), deps, choice)))
      const { data: rows } = await db.from('transactions').select('id, external_id, poll_count, next_poll_at, created_at').eq('session_id', sess.id).order('created_at')
      const active = rows[rows.length - 1]

      // 3. Webhook carrying the buyer's data (real FedaPay shape), GET failing.
      statusMode = 'throw'
      const webhook = {
        name: 'transaction.canceled',
        object: 'transaction',
        entity: { id: Number(active.external_id), status: 'canceled', metadata: { paid_customer: { firstname: FIRSTNAME, email: EMAIL, phone: PHONE } } },
      }
      const outcome = await handleGatewayWebhook(gatewayCode, webhook, { ...deps, defer: () => {} }).catch((err: unknown) => {
        // Exactly what the webhook route does with an unexpected error.
        Sentry.captureException(safeError(err))
        return { decision: 'error' as const, errorName: (err as Error).name, externalId: null, eventName: null }
      })
      logWebhookDecision(gatewayCode, outcome)

      // 4. Polling: the GET now answers failed + cause.
      statusMode = 'failed'
      await db.from('transactions').update({ next_poll_at: new Date(Date.now() - 1000).toISOString() }).eq('id', active.id)
      const { data: due } = await db.from('transactions').select('poll_count, next_poll_at, created_at').eq('id', active.id).single()
      await pollAttempt({ id: active.id, external_id: active.external_id, ...due, credential: { id: credentialId, gateway: gatewayCode } }, deps)

      // 5. An unexpected error whose message quotes the buyer, answered over HTTP.
      await body(paymentErrorResponse(Object.assign(new Error(`insert failed for ${EMAIL} ${PHONE} from ${IP}`), { details: `Failing row contains (${EMAIL}, ${PHONE})` })))

      const sentry = [...vi.mocked(Sentry.captureException).mock.calls, ...vi.mocked(Sentry.captureMessage).mock.calls].map((call) =>
        call.map((arg) => (arg instanceof Error ? `${arg.name}: ${arg.message}\n${arg.stack} ${JSON.stringify(arg)}` : JSON.stringify(arg))).join(' '),
      )
      const everything = [...consoleSpies.flatMap((s) => s.mock.calls.map((c) => c.map(String).join(' '))), ...sentry, ...httpBodies].join('\n')

      expect(everything.length).toBeGreaterThan(0)
      for (const value of SENSITIVE) expect(everything).not.toContain(value)
    } finally {
      consoleSpies.forEach((s) => s.mockRestore())
    }
  })
})
