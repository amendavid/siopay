import { describe, it, expect, vi, beforeEach } from 'vitest'
import { verifyAndFetchStatus } from '../verify-transaction'
import { TransactionStatus } from '../types'

// Mock the idempotence module — no real DB in unit tests.
vi.mock('@/lib/payments/idempotence', () => ({
  findTransactionByExternalId: vi.fn(),
  writeTransactionStatus: vi.fn(),
  listSucceededAttempts: vi.fn(async () => [{ id: 'tx-1', external_id: 'ref' }]),
  expireSiblingAttempts: vi.fn(async () => []),
  checkUnreferencedSiblingsNow: vi.fn(async () => {}),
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
  expireSiblingAttempts,
} from '@/lib/payments/idempotence'
const mockExpireSiblings = vi.mocked(expireSiblingAttempts)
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
  it('unknown reference → decision ignored_unknown', async () => {
    mockFind.mockResolvedValue(null)
    const result = await verifyAndFetchStatus(uniq(), mockProvider, 0)
    expect(result).toEqual({ decision: 'ignored_unknown' })
    expect(mockProvider.getTransactionStatus).not.toHaveBeenCalled()
  })

  it('already succeeded → decision ignored_terminal', async () => {
    const ref = uniq()
    mockFind.mockResolvedValue(makeTx(TransactionStatus.succeeded, ref))
    const result = await verifyAndFetchStatus(ref, mockProvider, 0)
    expect(result).toEqual({ decision: 'ignored_terminal' })
    expect(mockProvider.getTransactionStatus).not.toHaveBeenCalled()
  })

  it('already failed → decision ignored_terminal', async () => {
    const ref = uniq()
    mockFind.mockResolvedValue(makeTx(TransactionStatus.failed, ref))
    const result = await verifyAndFetchStatus(ref, mockProvider, 0)
    expect(result).toEqual({ decision: 'ignored_terminal' })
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
    expect(first.decision).toBe('status_written')

    // Second call within 60 s → throttled.
    const second = await verifyAndFetchStatus(ref, mockProvider, 60_000)
    expect(second).toMatchObject({ decision: 'throttled' })
    expect(second.decision === 'throttled' && second.retryInMs).toBeGreaterThan(0)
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

    expect(await verifyAndFetchStatus(ref, mockProvider, 0)).toEqual({ decision: 'verified_unchanged' })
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
  it('processing + gateway processing → no write, no Sentry, decision verified_unchanged', async () => {
    const ref = uniq()
    mockFind.mockResolvedValue(makeTx(TransactionStatus.processing, ref))
    mockProvider.getTransactionStatus.mockResolvedValue({ status: 'processing' })

    expect(await verifyAndFetchStatus(ref, mockProvider, 0)).toEqual({ decision: 'verified_unchanged' })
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
  })

  it('session only follows now, but another attempt was already recorded paid → double payment reported (30 Dec)', async () => {
    const ref = uniq()
    succeedOnSession(ref)
    mockMarkSession.mockResolvedValueOnce({ status: 'reussie', alreadySucceeded: false })
    mockListSucceeded.mockResolvedValueOnce([
      { id: 'tx-earlier', external_id: 'ref-earlier' },
      { id: 'tx-1', external_id: ref },
    ])
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await verifyAndFetchStatus(ref, mockProvider, 0)
    expect(Sentry.captureMessage).toHaveBeenCalledWith('Several successful attempts on one checkout session', expect.anything())
    warn.mockRestore()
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

describe('verifyAndFetchStatus — decisions (webhook_decision journal, 21-22 Dec)', () => {
  it('status written → decision status_written with the transaction and its new status', async () => {
    const ref = uniq()
    mockFind.mockResolvedValue(makeTx(TransactionStatus.processing, ref))
    mockProvider.getTransactionStatus.mockResolvedValue({ status: 'failed', failureReason: 'unknown' })
    mockWrite.mockResolvedValue(TransactionStatus.failed)
    const result = await verifyAndFetchStatus(ref, mockProvider, 0)
    expect(result).toMatchObject({ decision: 'status_written', newStatus: TransactionStatus.failed, transaction: { id: 'tx-1' } })
  })

  it('the gateway cannot produce a trustworthy status (null) → decision error, UnverifiableStatus', async () => {
    const ref = uniq()
    mockFind.mockResolvedValue(makeTx(TransactionStatus.processing, ref))
    mockProvider.getTransactionStatus.mockResolvedValue(null)
    expect(await verifyAndFetchStatus(ref, mockProvider, 0)).toEqual({ decision: 'error', errorName: 'UnverifiableStatus' })
  })

  it.each([
    ['the write fails', () => mockWrite.mockRejectedValueOnce(new Error('outage'))],
    ['the attempt moves twice under us', () => mockWrite.mockResolvedValueOnce(null).mockResolvedValueOnce(null)],
  ])('SUCCESS proven but %s → error SuccessNotRecorded, alerted; session and siblings untouched (30 Dec)', async (_label, breakIt) => {
    const ref = uniq()
    mockFind.mockResolvedValue(makeTx(TransactionStatus.processing, ref))
    mockProvider.getTransactionStatus.mockResolvedValue({ status: 'succeeded' })
    breakIt()
    expect(await verifyAndFetchStatus(ref, mockProvider, 0)).toEqual({ decision: 'error', errorName: 'SuccessNotRecorded' })
    expect(Sentry.captureMessage).toHaveBeenCalledWith('Payment proven by the gateway but not recorded: to be tried again', expect.objectContaining({ level: 'error' }))
    expect(mockMarkSession).not.toHaveBeenCalled()
    expect(mockExpireSiblings).not.toHaveBeenCalled()
  })

  it('illegal transition refused by the state machine → decision error, InvalidTransition (and Sentry)', async () => {
    const ref = uniq()
    mockFind.mockResolvedValue(makeTx(TransactionStatus.processing, ref))
    mockProvider.getTransactionStatus.mockResolvedValue({ status: 'failed', failureReason: 'unknown' })
    mockWrite.mockRejectedValueOnce(new Error('Invalid transaction transition: processing → payment_failed'))
    expect(await verifyAndFetchStatus(ref, mockProvider, 0)).toEqual({ decision: 'error', errorName: 'InvalidTransition' })
    expect(Sentry.captureException).toHaveBeenCalled()
  })
})

describe('sibling attempts of a paid session (decision of 21 Dec)', () => {
  function succeed(ref: string) {
    mockFind.mockResolvedValue(makeTx(TransactionStatus.processing, ref))
    mockProvider.getTransactionStatus.mockResolvedValue({ status: 'succeeded' })
    mockWrite.mockResolvedValue(TransactionStatus.succeeded)
  }

  it('first success → session reussie, then the other active attempts are expired (session id, the succeeded attempt excluded)', async () => {
    const ref = uniq()
    succeed(ref)
    mockMarkSession.mockResolvedValueOnce({ status: 'reussie', alreadySucceeded: false })
    mockExpireSiblings.mockResolvedValueOnce([{ id: 'tx-2', external_id: 'ref-sib' }])
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    await verifyAndFetchStatus(ref, mockProvider, 0)

    expect(mockExpireSiblings).toHaveBeenCalledWith('sess-1', 'tx-1')
    expect(mockMarkSession.mock.invocationCallOrder[0]).toBeLessThan(mockExpireSiblings.mock.invocationCallOrder[0])
    expect(warn).toHaveBeenCalledWith(
      JSON.stringify({ event: 'sibling_attempts_expired', sessionId: 'sess-1', succeededTransactionId: 'tx-1', transactionIds: ['tx-2'], externalIds: ['ref-sib'] }),
    )
    warn.mockRestore()
  })

  it('session ALREADY reussie (second success) → siblings expired too, double payment still reported', async () => {
    const ref = uniq()
    succeed(ref)
    mockMarkSession.mockResolvedValueOnce({ status: 'reussie', alreadySucceeded: true })
    mockListSucceeded.mockResolvedValueOnce([{ id: 'tx-first', external_id: 'ref-first' }, { id: 'tx-1', external_id: ref }])
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    await verifyAndFetchStatus(ref, mockProvider, 0)

    expect(mockExpireSiblings).toHaveBeenCalledWith('sess-1', 'tx-1')
    expect(Sentry.captureMessage).toHaveBeenCalledWith('Several successful attempts on one checkout session', expect.anything())
    warn.mockRestore()
  })

  it('no sibling to expire → no sibling log', async () => {
    const ref = uniq()
    succeed(ref)
    mockMarkSession.mockResolvedValueOnce({ status: 'reussie', alreadySucceeded: false })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await verifyAndFetchStatus(ref, mockProvider, 0)
    expect(warn).not.toHaveBeenCalled()
    warn.mockRestore()
  })

  it('expiring the siblings fails → the success is NEVER undone; Sentry alert with ids only', async () => {
    const ref = uniq()
    succeed(ref)
    mockMarkSession.mockResolvedValueOnce({ status: 'reussie', alreadySucceeded: false })
    mockExpireSiblings.mockRejectedValueOnce(new Error('db down'))

    const result = await verifyAndFetchStatus(ref, mockProvider, 0)

    expect(result).toMatchObject({ decision: 'status_written', newStatus: TransactionStatus.succeeded })
    expect(mockWrite).toHaveBeenCalledTimes(1)
    expect(Sentry.captureException).toHaveBeenCalledWith(expect.any(Error), { extra: { sessionId: 'sess-1', succeededTransactionId: 'tx-1' } })
  })

  it('the session could not be marked reussie → siblings left alone (the decision follows the session)', async () => {
    const ref = uniq()
    succeed(ref)
    mockMarkSession.mockRejectedValueOnce(new Error('db down'))
    await verifyAndFetchStatus(ref, mockProvider, 0)
    expect(mockExpireSiblings).not.toHaveBeenCalled()
  })

  it('a failed attempt never expires its siblings', async () => {
    const ref = uniq()
    mockFind.mockResolvedValue(makeTx(TransactionStatus.processing, ref))
    mockProvider.getTransactionStatus.mockResolvedValue({ status: 'failed', failureReason: 'unknown' })
    mockWrite.mockResolvedValue(TransactionStatus.failed)
    await verifyAndFetchStatus(ref, mockProvider, 0)
    expect(mockExpireSiblings).not.toHaveBeenCalled()
  })
})
