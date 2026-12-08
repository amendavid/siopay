import { describe, it, expect, vi, beforeEach } from 'vitest'
import { verifyAndFetchStatus } from '../verify-transaction'
import { TransactionStatus } from '../types'

// Mock the idempotence module — no real DB in unit tests.
vi.mock('@/lib/payments/idempotence', () => ({
  findTransactionByExternalId: vi.fn(),
  writeTransactionStatus: vi.fn(),
  listSucceededAttempts: vi.fn(),
}))

// Mock Sentry to avoid initialisation errors in test env.
vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }))
import * as Sentry from '@sentry/nextjs'

vi.mock('@/lib/payments/session-status', () => ({ markSessionSucceeded: vi.fn() }))
import { markSessionSucceeded } from '@/lib/payments/session-status'
const mockMarkSession = vi.mocked(markSessionSucceeded)

import {
  findTransactionByExternalId,
  writeTransactionStatus,
  listSucceededAttempts,
} from '@/lib/payments/idempotence'
const mockListSucceeded = vi.mocked(listSucceededAttempts)

const mockFind = vi.mocked(findTransactionByExternalId)
const mockWrite = vi.mocked(writeTransactionStatus)

function makeTx(payment_status: TransactionStatus, ref = 'ref') {
  return {
    id: 'tx-1',
    session_id: 'sess-1',
    space_id: 'space-1',
    external_id: ref,
    gateway_credential_id: null,
    payment_status,
    amount: 5000,
    currency: 'XOF',
  }
}

const mockProvider = { getTransactionStatus: vi.fn() }

// Each test uses a unique externalId so the module-level anti-rafale Map
// never carries state from a previous test.
let seq = 0
function uniq() { return `ref-${++seq}` }

beforeEach(() => {
  vi.clearAllMocks()
})

describe('verifyAndFetchStatus — silent rejections (no outbound call)', () => {
  it('returns null for an unknown reference', async () => {
    mockFind.mockResolvedValue(null)
    const result = await verifyAndFetchStatus(uniq(), mockProvider, 0)
    expect(result).toBeNull()
    expect(mockProvider.getTransactionStatus).not.toHaveBeenCalled()
  })

  it('returns null when the transaction is already succeeded', async () => {
    const ref = uniq()
    mockFind.mockResolvedValue(makeTx(TransactionStatus.succeeded, ref))
    const result = await verifyAndFetchStatus(ref, mockProvider, 0)
    expect(result).toBeNull()
    expect(mockProvider.getTransactionStatus).not.toHaveBeenCalled()
  })

  it('returns null when the transaction is already failed', async () => {
    const ref = uniq()
    mockFind.mockResolvedValue(makeTx(TransactionStatus.failed, ref))
    const result = await verifyAndFetchStatus(ref, mockProvider, 0)
    expect(result).toBeNull()
    expect(mockProvider.getTransactionStatus).not.toHaveBeenCalled()
  })
})

describe('verifyAndFetchStatus — successful resolution', () => {
  it('returns the new status when gateway reports succeeded', async () => {
    const ref = uniq()
    mockFind.mockResolvedValue(makeTx(TransactionStatus.processing, ref))
    mockProvider.getTransactionStatus.mockResolvedValue({ status: 'succeeded' })
    mockWrite.mockResolvedValue(TransactionStatus.succeeded)

    const result = await verifyAndFetchStatus(ref, mockProvider, 0)
    expect(result).not.toBeNull()
    expect(result?.newStatus).toBe(TransactionStatus.succeeded)
    // writeTransactionStatus now receives an event, not a raw status
    expect(mockWrite).toHaveBeenCalledWith('tx-1', 'processing', 'payment_succeeded', {})
  })

  it('returns the new status when gateway reports failed, forwarding the failure reason', async () => {
    const ref = uniq()
    mockFind.mockResolvedValue(makeTx(TransactionStatus.processing, ref))
    mockProvider.getTransactionStatus.mockResolvedValue({ status: 'failed', failureReason: 'insufficient_balance' })
    mockWrite.mockResolvedValue(TransactionStatus.failed)

    const result = await verifyAndFetchStatus(ref, mockProvider, 0)
    expect(result?.newStatus).toBe(TransactionStatus.failed)
    expect(mockWrite).toHaveBeenCalledWith('tx-1', 'processing', 'payment_failed', {
      failureReason: 'insufficient_balance',
    })
  })
})

describe('verifyAndFetchStatus — anti-rafale', () => {
  it('throttles a second call within the minimum interval', async () => {
    const ref = uniq() // fresh ref → Map has no prior entry
    mockFind.mockResolvedValue(makeTx(TransactionStatus.processing, ref))
    mockProvider.getTransactionStatus.mockResolvedValue({ status: 'succeeded' })
    mockWrite.mockResolvedValue(TransactionStatus.succeeded)

    // First call — succeeds and stamps the Map.
    const first = await verifyAndFetchStatus(ref, mockProvider, 60_000)
    expect(first).not.toBeNull()

    // Second call within 60 s → throttled.
    const second = await verifyAndFetchStatus(ref, mockProvider, 60_000)
    expect(second).toBeNull()
    expect(mockProvider.getTransactionStatus).toHaveBeenCalledTimes(1)
  })

  it('allows calls when minIntervalMs = 0 (interval already elapsed)', async () => {
    const ref = uniq()
    mockFind.mockResolvedValue(makeTx(TransactionStatus.processing, ref))
    mockProvider.getTransactionStatus.mockResolvedValue({ status: 'succeeded' })
    mockWrite.mockResolvedValue(TransactionStatus.succeeded)

    await verifyAndFetchStatus(ref, mockProvider, 0)
    await verifyAndFetchStatus(ref, mockProvider, 0)
    expect(mockProvider.getTransactionStatus).toHaveBeenCalledTimes(2)
  })
})

describe('verifyAndFetchStatus — CAS retry on concurrent write', () => {
  it('retries once when the first CAS write is lost', async () => {
    const ref = uniq()
    const processing = makeTx(TransactionStatus.processing, ref)
    mockFind
      .mockResolvedValueOnce(processing)
      .mockResolvedValueOnce(processing)
    mockProvider.getTransactionStatus.mockResolvedValue({ status: 'succeeded' })
    mockWrite.mockResolvedValueOnce(null).mockResolvedValueOnce(TransactionStatus.succeeded)

    const result = await verifyAndFetchStatus(ref, mockProvider, 0)
    expect(result?.newStatus).toBe(TransactionStatus.succeeded)
    expect(mockWrite).toHaveBeenCalledTimes(2)
  })
})

describe('verifyAndFetchStatus — event derived from the current stored status', () => {
  it('expired + gateway succeeded → late_webhook_succeeded (not payment_succeeded)', async () => {
    const ref = uniq()
    mockFind.mockResolvedValue(makeTx(TransactionStatus.expired, ref))
    mockProvider.getTransactionStatus.mockResolvedValue({ status: 'succeeded' })
    mockWrite.mockResolvedValue(TransactionStatus.succeeded)

    const result = await verifyAndFetchStatus(ref, mockProvider, 0)
    expect(result?.newStatus).toBe(TransactionStatus.succeeded)
    expect(mockWrite).toHaveBeenCalledWith('tx-1', 'expired', 'late_webhook_succeeded', {})
  })

  it('expired + gateway failed → late_webhook_failed with its failure reason', async () => {
    const ref = uniq()
    mockFind.mockResolvedValue(makeTx(TransactionStatus.expired, ref))
    mockProvider.getTransactionStatus.mockResolvedValue({ status: 'failed', failureReason: 'operator_timeout' })
    mockWrite.mockResolvedValue(TransactionStatus.failed)

    await verifyAndFetchStatus(ref, mockProvider, 0)
    expect(mockWrite).toHaveBeenCalledWith('tx-1', 'expired', 'late_webhook_failed', {
      failureReason: 'operator_timeout',
    })
  })

  it('expired + gateway still in progress → nothing to apply, no write', async () => {
    const ref = uniq()
    mockFind.mockResolvedValue(makeTx(TransactionStatus.expired, ref))
    mockProvider.getTransactionStatus.mockResolvedValue({ status: 'processing' })

    expect(await verifyAndFetchStatus(ref, mockProvider, 0)).toBeNull()
    expect(mockWrite).not.toHaveBeenCalled()
  })

  it('pending / processing keep payment_succeeded (unchanged)', async () => {
    for (const status of [TransactionStatus.pending, TransactionStatus.processing]) {
      mockWrite.mockClear()
      const ref = uniq()
      mockFind.mockResolvedValue(makeTx(status, ref))
      mockProvider.getTransactionStatus.mockResolvedValue({ status: 'succeeded' })
      mockWrite.mockResolvedValue(TransactionStatus.succeeded)

      await verifyAndFetchStatus(ref, mockProvider, 0)
      expect(mockWrite).toHaveBeenCalledWith('tx-1', status, 'payment_succeeded', {})
    }
  })

  it('CAS retry re-derives the event when a concurrent writer moved the row to expired', async () => {
    const ref = uniq()
    mockFind
      .mockResolvedValueOnce(makeTx(TransactionStatus.processing, ref))
      .mockResolvedValueOnce(makeTx(TransactionStatus.expired, ref))
    mockProvider.getTransactionStatus.mockResolvedValue({ status: 'succeeded' })
    mockWrite.mockResolvedValueOnce(null).mockResolvedValueOnce(TransactionStatus.succeeded)

    const result = await verifyAndFetchStatus(ref, mockProvider, 0)
    expect(result?.newStatus).toBe(TransactionStatus.succeeded)
    expect(mockWrite).toHaveBeenNthCalledWith(1, 'tx-1', 'processing', 'payment_succeeded', {})
    expect(mockWrite).toHaveBeenNthCalledWith(2, 'tx-1', 'expired', 'late_webhook_succeeded', {})
  })
})

describe('verifyAndFetchStatus — redundant status is a no-op', () => {
  it('processing + gateway processing → no write, no Sentry, returns null', async () => {
    const ref = uniq()
    mockFind.mockResolvedValue(makeTx(TransactionStatus.processing, ref))
    mockProvider.getTransactionStatus.mockResolvedValue({ status: 'processing' })

    expect(await verifyAndFetchStatus(ref, mockProvider, 0)).toBeNull()
    expect(mockWrite).not.toHaveBeenCalled()
    expect(Sentry.captureException).not.toHaveBeenCalled()
  })

  it('pending + gateway processing is a real transition (start_processing), not a no-op', async () => {
    const ref = uniq()
    mockFind.mockResolvedValue(makeTx(TransactionStatus.pending, ref))
    mockProvider.getTransactionStatus.mockResolvedValue({ status: 'processing' })
    mockWrite.mockResolvedValue(TransactionStatus.processing)

    await verifyAndFetchStatus(ref, mockProvider, 0)
    expect(mockWrite).toHaveBeenCalledWith('tx-1', 'pending', 'start_processing', {})
  })
})

describe('verifyAndFetchStatus — checkout session sync', () => {
  it('succeeded → markSessionSucceeded(session_id)', async () => {
    const ref = uniq()
    mockFind.mockResolvedValue(makeTx(TransactionStatus.processing, ref))
    mockProvider.getTransactionStatus.mockResolvedValue({ status: 'succeeded' })
    mockWrite.mockResolvedValue(TransactionStatus.succeeded)

    await verifyAndFetchStatus(ref, mockProvider, 0)
    expect(mockMarkSession).toHaveBeenCalledWith('sess-1')
  })

  it('failed → session untouched', async () => {
    const ref = uniq()
    mockFind.mockResolvedValue(makeTx(TransactionStatus.processing, ref))
    mockProvider.getTransactionStatus.mockResolvedValue({ status: 'failed', failureReason: 'unknown' })
    mockWrite.mockResolvedValue(TransactionStatus.failed)

    await verifyAndFetchStatus(ref, mockProvider, 0)
    expect(mockMarkSession).not.toHaveBeenCalled()
  })

  it('session sync error → Sentry alert, transaction result still returned', async () => {
    const ref = uniq()
    mockFind.mockResolvedValue(makeTx(TransactionStatus.processing, ref))
    mockProvider.getTransactionStatus.mockResolvedValue({ status: 'succeeded' })
    mockWrite.mockResolvedValue(TransactionStatus.succeeded)
    mockMarkSession.mockRejectedValueOnce(new Error('db down'))

    const result = await verifyAndFetchStatus(ref, mockProvider, 0)
    expect(result?.newStatus).toBe(TransactionStatus.succeeded)
    expect(Sentry.captureException).toHaveBeenCalled()
  })
})

describe('verifyAndFetchStatus — several successful attempts on one session', () => {
  function succeedOnSession(ref: string) {
    mockFind.mockResolvedValue(makeTx(TransactionStatus.processing, ref))
    mockProvider.getTransactionStatus.mockResolvedValue({ status: 'succeeded' })
    mockWrite.mockResolvedValue(TransactionStatus.succeeded)
  }

  it('first success: session moves to reussie, no double-payment report', async () => {
    const ref = uniq()
    succeedOnSession(ref)
    mockMarkSession.mockResolvedValueOnce({ status: 'reussie', alreadySucceeded: false })

    await verifyAndFetchStatus(ref, mockProvider, 0)

    expect(Sentry.captureMessage).not.toHaveBeenCalled()
    expect(mockListSucceeded).not.toHaveBeenCalled()
  })

  it('second success on a session already reussie: recorded, then reported with session id, our ids and external ids', async () => {
    const ref = uniq()
    succeedOnSession(ref)
    mockMarkSession.mockResolvedValueOnce({ status: 'reussie', alreadySucceeded: true })
    mockListSucceeded.mockResolvedValueOnce([
      { id: 'tx-0', external_id: 'ref-first' },
      { id: 'tx-1', external_id: ref },
    ])
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const result = await verifyAndFetchStatus(ref, mockProvider, 0)

    expect(result?.newStatus).toBe(TransactionStatus.succeeded)
    const fields = { sessionId: 'sess-1', transactionIds: ['tx-0', 'tx-1'], externalIds: ['ref-first', ref] }
    expect(Sentry.captureMessage).toHaveBeenCalledWith(expect.any(String), { level: 'warning', extra: fields })
    expect(warn).toHaveBeenCalledWith(JSON.stringify({ event: 'double_payment_on_session', ...fields }))
    warn.mockRestore()
  })

  it('listing the successful attempts fails: still reported, with the current attempt ids', async () => {
    const ref = uniq()
    succeedOnSession(ref)
    mockMarkSession.mockResolvedValueOnce({ status: 'reussie', alreadySucceeded: true })
    mockListSucceeded.mockRejectedValueOnce(new Error('db down'))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    await verifyAndFetchStatus(ref, mockProvider, 0)

    expect(Sentry.captureMessage).toHaveBeenCalledWith(expect.any(String), {
      level: 'warning',
      extra: { sessionId: 'sess-1', transactionIds: ['tx-1'], externalIds: [ref] },
    })
    warn.mockRestore()
  })
})
