import { TransactionStatus } from './types'

export type TransactionEvent =
  | 'start_processing'
  | 'payment_succeeded'
  | 'payment_failed'
  | 'expire'
  | 'late_webhook_succeeded'
  | 'late_webhook_failed'
  | 'payment_found_after_refusal'
  | 'pending_payment_found_after_refusal'

const VALID_TRANSITIONS: Record<TransactionStatus, Partial<Record<TransactionEvent, TransactionStatus>>> = {
  pending: {
    start_processing: 'processing',
    payment_succeeded: 'succeeded',
    payment_failed: 'failed',
    // Polling gave up without a single successful GET (gateway unreachable).
    expire: 'expired',
  },
  processing: {
    payment_succeeded: 'succeeded',
    payment_failed: 'failed',
    expire: 'expired',
  },
  expired: {
    // Only a late webhook can resolve an expired transaction.
    late_webhook_succeeded: 'succeeded',
    late_webhook_failed: 'failed',
  },
  succeeded: {},
  failed: {
    // Decisions of 30 Dec: only a single call failed WITHOUT a reference, on the
    // proof of an authenticated search. Written by recoverFailedAttempt alone.
    payment_found_after_refusal: 'succeeded',
    pending_payment_found_after_refusal: 'processing',
  },
}

export function transitionTransaction(
  current: TransactionStatus,
  event: TransactionEvent,
): TransactionStatus | Error {
  const next = VALID_TRANSITIONS[current][event]
  if (next === undefined) {
    return new Error(`Invalid transaction transition: ${current} → ${event}`)
  }
  return next
}
