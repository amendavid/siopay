import * as Sentry from '@sentry/nextjs'
import type { PaymentGateway } from './gateway'
import { findTransactionById, recordGatewayReference, type ReferencedTransaction, type TransactionRow } from './idempotence'

export type AttachOutcome = { outcome: 'attached'; row: ReferencedTransaction } | { outcome: 'none' | 'mismatch' }

/**
 * Single-call attempts only (decisions of 24 Dec): the row exists before the
 * request, so its reference is missing if the answer was lost. The gateway is
 * searched by OUR id; the reference is attached only when everything matches
 * (checked by the gateway). It gives no status: the caller then follows the
 * usual path. Throws when the gateway gives no clear answer.
 */
export async function attachMissingReference(row: TransactionRow, gateway: PaymentGateway): Promise<AttachOutcome> {
  if (!gateway.singleCall) throw new Error(`Gateway ${gateway.name} cannot search a payment by our id`)
  const search = await gateway.singleCall.findReference({
    transactionId: row.id,
    money: { amount: Number(row.amount), currency: row.currency },
  })
  if (search.result !== 'found') return { outcome: search.result }

  if (!(await recordGatewayReference(row.id, search.externalId))) {
    Sentry.captureMessage('Gateway reference not attached: the attempt or the reference is already bound', {
      level: 'error',
      extra: { transactionId: row.id, externalId: search.externalId },
    })
    return { outcome: 'mismatch' }
  }
  // Read again: the attempt may have been closed while the gateway was searched.
  const attached = { ...(await findTransactionById(row.id)), external_id: search.externalId }
  if (attached.payment_status === 'failed') {
    Sentry.captureMessage('Gateway payment found for an attempt already failed', {
      level: 'error',
      extra: { transactionId: row.id, externalId: search.externalId, sessionId: row.session_id },
    })
  }
  return { outcome: 'attached', row: attached }
}

/** A single-call attempt closed without a reference (decision of 24 Dec): a late payment on it could not be detected. */
export function reportExpiredWithoutReference(transactionId: string): void {
  console.warn(JSON.stringify({ event: 'attempt_expired_without_reference', transactionId }))
  Sentry.captureMessage('Attempt expired without a gateway reference', { level: 'warning', extra: { transactionId } })
}
