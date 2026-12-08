import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }))
import * as Sentry from '@sentry/nextjs'

vi.mock('@/lib/payments/webhook', () => ({ handleGatewayWebhook: vi.fn() }))
import { handleGatewayWebhook } from '@/lib/payments/webhook'
const mockHandle = vi.mocked(handleGatewayWebhook)

vi.mock('@/lib/analytics/events', () => ({ logEvent: vi.fn() }))
import { logEvent } from '@/lib/analytics/events'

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

beforeEach(() => vi.clearAllMocks())

describe('POST /api/webhooks/[gateway]', () => {
  it('hands the raw body and the gateway code to the verification, nothing pre-read', async () => {
    mockHandle.mockResolvedValue(null)
    const body = { name: 'transaction.approved', entity: { id: 42, status: 'approved' } }

    const res = await POST(post(JSON.stringify(body)), ctx)

    expect(res.status).toBe(200)
    expect(mockHandle).toHaveBeenCalledWith('fedapay', body)
  })

  it('verified success → payment_succeeded event with the transaction id', async () => {
    mockHandle.mockResolvedValue({ transaction: tx, newStatus: 'succeeded' })
    await POST(post('{}'), ctx)
    expect(logEvent).toHaveBeenCalledWith({ type: 'payment_succeeded', space_id: 'space-1', session_id: 'sess-1', transaction_id: 'tx-1' })
  })

  it('nothing verified (unknown, terminal, throttled, still pending) → 200, no event', async () => {
    mockHandle.mockResolvedValue(null)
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
