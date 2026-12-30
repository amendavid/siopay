import { describe, it, expect } from 'vitest'
import { transitionTransaction } from '../transaction-state-machine'
import { TransactionStatus } from '../types'

describe('transitionTransaction — valid transitions', () => {
  it('pending → start_processing → processing', () => {
    expect(transitionTransaction(TransactionStatus.pending, 'start_processing')).toBe(TransactionStatus.processing)
  })

  it('processing → payment_succeeded → succeeded', () => {
    expect(transitionTransaction(TransactionStatus.processing, 'payment_succeeded')).toBe(TransactionStatus.succeeded)
  })

  it('processing → payment_failed → failed', () => {
    expect(transitionTransaction(TransactionStatus.processing, 'payment_failed')).toBe(TransactionStatus.failed)
  })

  it('pending → expire → expired (polling exhausted without any successful GET)', () => {
    expect(transitionTransaction(TransactionStatus.pending, 'expire')).toBe(TransactionStatus.expired)
  })

  it('processing → expire → expired', () => {
    expect(transitionTransaction(TransactionStatus.processing, 'expire')).toBe(TransactionStatus.expired)
  })

  it('expired → late_webhook_succeeded → succeeded', () => {
    expect(transitionTransaction(TransactionStatus.expired, 'late_webhook_succeeded')).toBe(TransactionStatus.succeeded)
  })

  it('expired → late_webhook_failed → failed', () => {
    expect(transitionTransaction(TransactionStatus.expired, 'late_webhook_failed')).toBe(TransactionStatus.failed)
  })

  it('pending → payment_succeeded (skipping processing) → succeeded', () => {
    expect(transitionTransaction(TransactionStatus.pending, 'payment_succeeded')).toBe(TransactionStatus.succeeded)
  })

  it('pending → payment_failed (skipping processing) → failed', () => {
    expect(transitionTransaction(TransactionStatus.pending, 'payment_failed')).toBe(TransactionStatus.failed)
  })
})

describe('transitionTransaction — invalid transitions', () => {
  it('succeeded → any event → Error (no refund, no reopening)', () => {
    expect(transitionTransaction(TransactionStatus.succeeded, 'payment_failed')).toBeInstanceOf(Error)
    expect(transitionTransaction(TransactionStatus.succeeded, 'start_processing')).toBeInstanceOf(Error)
    expect(transitionTransaction(TransactionStatus.succeeded, 'expire')).toBeInstanceOf(Error)
  })

  it('failed → any event → Error, except a payment found after a refusal (decision of 30 Dec)', () => {
    for (const event of ['start_processing', 'payment_succeeded', 'payment_failed', 'expire', 'late_webhook_succeeded', 'late_webhook_failed'] as const) {
      expect(transitionTransaction(TransactionStatus.failed, event)).toBeInstanceOf(Error)
    }
    expect(transitionTransaction(TransactionStatus.failed, 'payment_found_after_refusal')).toBe(TransactionStatus.succeeded)
    expect(transitionTransaction(TransactionStatus.failed, 'pending_payment_found_after_refusal')).toBe(TransactionStatus.processing)
  })

  it.each(['pending', 'processing', 'expired', 'succeeded'] as const)('payment_found_after_refusal from %s → Error', (from) => {
    expect(transitionTransaction(from, 'payment_found_after_refusal')).toBeInstanceOf(Error)
    expect(transitionTransaction(from, 'pending_payment_found_after_refusal')).toBeInstanceOf(Error)
  })

  it('expired → payment_succeeded (not via late webhook) → Error', () => {
    expect(transitionTransaction(TransactionStatus.expired, 'payment_succeeded')).toBeInstanceOf(Error)
  })
})
