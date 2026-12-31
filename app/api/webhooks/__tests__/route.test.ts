import { createHmac, hkdfSync, randomBytes } from 'node:crypto'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }))
import * as Sentry from '@sentry/nextjs'

vi.mock('@/lib/payments/webhook', () => ({ handleGatewayWebhook: vi.fn() }))
import { handleGatewayWebhook } from '@/lib/payments/webhook'
const mockHandle = vi.mocked(handleGatewayWebhook)

vi.mock('@/lib/analytics/events', () => ({ logEvent: vi.fn() }))
import { logEvent } from '@/lib/analytics/events'

import { loggedReference } from '@/lib/payments/webhook-journal'
import { POST } from '../[gateway]/route'

let ipSeq = 0
function post(body: string): Request {
  return new Request('https://siopay.test/api/webhooks/fedapay', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': `10.1.0.${++ipSeq % 250}` },
    body,
  })
}
const ctx = { params: Promise.resolve({ gateway: 'fedapay' }) }
const tx = { id: 'tx-1', session_id: 'sess-1', space_id: 'space-1', external_id: '42', gateway_credential_id: 'c', payment_status: 'processing' as const, amount: 100, currency: 'XOF' }

// A real-shaped payload carrying personal data: none of it may reach a log line.
const PAYLOAD = {
  name: 'transaction.canceled',
  object: 'transaction',
  entity: { id: 42, status: 'canceled', amount: 100, metadata: { paid_customer: { firstname: 'GUARDfirst', lastname: 'GUARDlast', email: 'guard@example.test' } } },
}

let info: ReturnType<typeof vi.spyOn>
let warn: ReturnType<typeof vi.spyOn>
beforeEach(() => {
  vi.clearAllMocks()
  vi.stubEnv('ENCRYPTION_KEY', randomBytes(32).toString('base64'))
  info = vi.spyOn(console, 'info').mockImplementation(() => {})
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => {
  vi.unstubAllEnvs()
  info.mockRestore()
  warn.mockRestore()
})

/** Every webhook_decision line written during the request. */
function decisionLines(): Record<string, unknown>[] {
  return [...info.mock.calls, ...warn.mock.calls]
    .map(([line]) => String(line))
    .filter((line) => line.includes('"webhook_decision"'))
    .map((line) => JSON.parse(line))
}
function expectNoPayloadInLogs() {
  const printed = JSON.stringify([info.mock.calls, warn.mock.calls])
  for (const leaked of ['GUARD', 'guard@example.test', 'paid_customer', 'metadata', '"amount"']) expect(printed).not.toContain(leaked)
}

describe('form bodies (PayDunya, 31 Dec)', () => {
  const form = (body: string, type = 'application/x-www-form-urlencoded; charset=UTF-8') =>
    new Request('https://siopay.test/api/webhooks/paydunya', { method: 'POST', headers: { 'content-type': type, 'x-forwarded-for': `10.2.0.${++ipSeq % 250}` }, body })
  const paydunya = { params: Promise.resolve({ gateway: 'paydunya' }) }

  it('fields are handed over as they are, under "form"', async () => {
    mockHandle.mockResolvedValue({ decision: 'verified_unchanged', externalId: 'tok', eventName: null })
    const res = await POST(form('data%5Binvoice%5D%5Btoken%5D=tok&data[status]=completed'), paydunya)
    expect(res.status).toBe(200)
    expect(mockHandle).toHaveBeenCalledWith('paydunya', { form: { 'data[invoice][token]': 'tok', 'data[status]': 'completed' } })
  })

  it('larger than 64 KB → 200, never handed over', async () => {
    const res = await POST(form(`a=${'x'.repeat(70_000)}`), paydunya)
    expect(res.status).toBe(200)
    expect(mockHandle).not.toHaveBeenCalled()
  })
})

describe('POST /api/webhooks/[gateway]', () => {
  it('hands the raw body and the gateway code to the verification, nothing pre-read', async () => {
    mockHandle.mockResolvedValue({ decision: 'verified_unchanged', externalId: '42', eventName: 'transaction.approved' })
    const body = { name: 'transaction.approved', entity: { id: 42, status: 'approved' } }

    const res = await POST(post(JSON.stringify(body)), ctx)

    expect(res.status).toBe(200)
    expect(mockHandle).toHaveBeenCalledWith('fedapay', body)
  })

  it('verified success → payment_succeeded event with the transaction id', async () => {
    mockHandle.mockResolvedValue({ decision: 'status_written', externalId: '42', eventName: 'transaction.approved', transaction: tx, newStatus: 'succeeded' })
    await POST(post('{}'), ctx)
    expect(logEvent).toHaveBeenCalledWith({ type: 'payment_succeeded', space_id: 'space-1', session_id: 'sess-1', transaction_id: 'tx-1' })
  })

  it('nothing written → 200, no event', async () => {
    mockHandle.mockResolvedValue({ decision: 'verified_unchanged', externalId: '42', eventName: 'transaction.updated' })
    const res = await POST(post('{}'), ctx)
    expect(res.status).toBe(200)
    expect(logEvent).not.toHaveBeenCalled()
  })

  it('verification error → 200 (the gateway must not retry-storm us), reported to Sentry', async () => {
    mockHandle.mockRejectedValue(new Error('db down'))
    const res = await POST(post('{}'), ctx)
    expect(res.status).toBe(200)
    expect(Sentry.captureException).toHaveBeenCalledTimes(1)
  })

  it('body that is not JSON → 200, never verified', async () => {
    const res = await POST(post('not json'), ctx)
    expect(res.status).toBe(200)
    expect(mockHandle).not.toHaveBeenCalled()
  })
})

describe('webhook_decision — one line per webhook received, ids only (decision of 21-22 Dec)', () => {
  it.each([
    ['ignored_terminal', { decision: 'ignored_terminal', externalId: '42', eventName: 'transaction.canceled' }],
    ['throttled_deferred', { decision: 'throttled_deferred', externalId: '42', eventName: 'transaction.canceled' }],
    ['throttled_coalesced', { decision: 'throttled_coalesced', externalId: '42', eventName: 'transaction.canceled' }],
    ['verified_unchanged', { decision: 'verified_unchanged', externalId: '42', eventName: 'transaction.canceled' }],
    ['status_written', { decision: 'status_written', externalId: '42', eventName: 'transaction.canceled', transaction: { ...tx, payment_status: 'failed' as const }, newStatus: 'failed' as const }],
  ] as const)('%s → exactly one line: gateway, gateway id, event name, decision', async (decision, outcome) => {
    mockHandle.mockResolvedValue(outcome)

    await POST(post(JSON.stringify(PAYLOAD)), ctx)

    expect(decisionLines()).toEqual([{ event: 'webhook_decision', gateway: 'fedapay', externalId: '42', eventName: 'transaction.canceled', decision }])
    expectNoPayloadInLogs()
  })

  it('unknown reference → its fingerprint, never its value: anyone can post a phone number there (decision of 29 Dec)', async () => {
    const PHONE = '90123456' // Togo, 8 digits
    const lineFor = async (externalId: string) => {
      info.mockClear()
      mockHandle.mockResolvedValue({ decision: 'ignored_unknown', externalId, eventName: 'transaction.canceled' })
      await POST(post(JSON.stringify({ name: 'transaction.canceled', entity: { id: externalId } })), ctx)
      return decisionLines()[0]
    }
    const line = await lineFor(PHONE)
    expect(line).toEqual({ event: 'webhook_decision', gateway: 'fedapay', externalId: null, externalIdHash: expect.stringMatching(/^[0-9a-f]{16}$/), eventName: 'transaction.canceled', decision: 'ignored_unknown' })
    expect(JSON.stringify([info.mock.calls, warn.mock.calls])).not.toContain(PHONE)

    // Same value → same fingerprint; another value or another key → another one.
    expect(await lineFor(PHONE)).toEqual(line)
    expect((await lineFor('90123457')).externalIdHash).not.toBe(line.externalIdHash)
    vi.stubEnv('ENCRYPTION_KEY', randomBytes(32).toString('base64'))
    expect((await lineFor(PHONE)).externalIdHash).not.toBe(line.externalIdHash)
    // Never computed with the encryption key itself, only with a subkey of it (decision of 30 Dec).
    const key = process.env.ENCRYPTION_KEY!
    const { externalIdHash } = await lineFor(PHONE)
    const subkey = Buffer.from(hkdfSync('sha256', Buffer.from(key, 'base64'), '', 'siopay/log-reference-fingerprint/v1', 32))
    expect(externalIdHash).toBe(createHmac('sha256', subkey).update(PHONE).digest('hex').slice(0, 16))
    for (const direct of [key, Buffer.from(key, 'base64')]) {
      for (const message of [PHONE, `webhook-reference:${PHONE}`]) {
        expect(externalIdHash).not.toBe(createHmac('sha256', direct).update(message).digest('hex').slice(0, 16))
      }
    }
    // No key: nothing at all rather than a hash anyone could reverse.
    vi.stubEnv('ENCRYPTION_KEY', '')
    expect((await lineFor(PHONE)).externalIdHash).toBe('unavailable')
  })

  it.each([
    ['deferred_ignored_unknown', false],
    ['a_decision_added_later', false],
    ['deferred_status_written', true],
    ['deferred_unchanged', true],
  ])('%s → reference written as is: %s', (decision, asIs) => {
    expect(loggedReference(decision, '90123456').externalId).toBe(asIs ? '90123456' : null)
  })

  it('verification outcome error (unverifiable status) → one line with the error NAME only', async () => {
    mockHandle.mockResolvedValue({ decision: 'error', errorName: 'UnverifiableStatus', externalId: '42', eventName: 'transaction.canceled' })
    await POST(post(JSON.stringify(PAYLOAD)), ctx)
    expect(decisionLines()).toEqual([
      { event: 'webhook_decision', gateway: 'fedapay', externalId: '42', eventName: 'transaction.canceled', decision: 'error', errorName: 'UnverifiableStatus' },
    ])
  })

  it('thrown error → one line, decision error with the error NAME only (never its message)', async () => {
    mockHandle.mockRejectedValue(Object.assign(new TypeError('fetch failed for GUARD secret'), {}))
    await POST(post(JSON.stringify(PAYLOAD)), ctx)
    expect(decisionLines()).toEqual([
      { event: 'webhook_decision', gateway: 'fedapay', externalId: null, eventName: null, decision: 'error', errorName: 'TypeError' },
    ])
    expectNoPayloadInLogs()
  })

  it('body that is not JSON → one line, ignored_unknown', async () => {
    await POST(post('not json'), ctx)
    expect(decisionLines()).toEqual([{ event: 'webhook_decision', gateway: 'fedapay', externalId: null, eventName: null, decision: 'ignored_unknown' }])
  })

  it('an odd gateway segment is never echoed as is', async () => {
    mockHandle.mockResolvedValue({ decision: 'ignored_unknown', externalId: null, eventName: null })
    await POST(post('{}'), { params: Promise.resolve({ gateway: 'Fed<script>' }) })
    expect(decisionLines()[0]).toMatchObject({ gateway: 'invalid', decision: 'ignored_unknown' })
  })
})

describe('rate limiting (decision of 22 Dec): ALWAYS 200, never 429 — over the threshold, not processed', () => {
  const sameIp = (body: string) =>
    new Request('https://siopay.test/api/webhooks/fedapay', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '10.9.9.9' },
      body,
    })

  it(`up to ${600} webhooks per minute from one IP → all processed; beyond → 200, NO verification (no GET), one rate_limited line each, ONE Sentry alert (ids and counter only)`, async () => {
    mockHandle.mockResolvedValue({ decision: 'verified_unchanged', externalId: '42', eventName: 'transaction.canceled' })

    for (let i = 0; i < 600; i++) expect((await POST(sameIp(JSON.stringify(PAYLOAD)), ctx)).status).toBe(200)
    expect(mockHandle).toHaveBeenCalledTimes(600)
    info.mockClear()
    warn.mockClear()

    // Never looked up: a phone number sent as a reference must not be repeated (29 Dec).
    const HASH = expect.stringMatching(/^[0-9a-f]{16}$/)
    const body = JSON.stringify({ ...PAYLOAD, entity: { ...PAYLOAD.entity, id: '90123456' } })
    const over1 = await POST(sameIp(body), ctx)
    const over2 = await POST(sameIp(body), ctx)

    expect([over1.status, over2.status]).toEqual([200, 200])
    expect(mockHandle).toHaveBeenCalledTimes(600)
    expect(decisionLines()).toEqual([
      { event: 'webhook_decision', gateway: 'fedapay', externalId: null, externalIdHash: HASH, eventName: 'transaction.canceled', decision: 'rate_limited' },
      { event: 'webhook_decision', gateway: 'fedapay', externalId: null, externalIdHash: HASH, eventName: 'transaction.canceled', decision: 'rate_limited' },
    ])
    expect(Sentry.captureMessage).toHaveBeenCalledTimes(1)
    expect(Sentry.captureMessage).toHaveBeenCalledWith('Webhook rate limit exceeded: webhooks not processed, polling takes over', {
      level: 'warning',
      extra: { gateway: 'fedapay', externalId: null, externalIdHash: HASH, count: 601, max: 600, windowMs: 60_000 },
    })
    const alert = JSON.stringify(vi.mocked(Sentry.captureMessage).mock.calls)
    for (const leaked of ['10.9.9.9', '90123456']) expect(alert).not.toContain(leaked)
    expect(JSON.stringify([info.mock.calls, warn.mock.calls])).not.toContain('90123456')
    expectNoPayloadInLogs()
  })
})
