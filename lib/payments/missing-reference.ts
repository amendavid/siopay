import * as Sentry from '@sentry/nextjs'
import { safeError } from '@/lib/observability/safe-error'
import type { PaymentGateway } from './gateway'
import { findTransactionById, recordGatewayReference, recoverFailedAttempt, type RecoveredStatus, type ReferencedTransaction, type TransactionRow } from './idempotence'
import { TransactionStatus } from './types'
import { settleRecoveredAttempt } from './verify-transaction'

export type AttachOutcome = { outcome: 'attached'; row: ReferencedTransaction } | { outcome: 'none' | 'mismatch' }

/**
 * Single-call attempts only (decisions of 24 Dec): the row exists before the
 * request, so its reference is missing if the answer was lost. The gateway is
 * searched by OUR id; the reference is attached only when everything matches
 * (checked by the gateway). The caller then follows the usual path — except
 * for an attempt failed meanwhile, settled here: the row returned is then
 * `succeeded` or `failed`, with nothing left to ask, or `processing` again. Throws when the gateway gives no clear answer.
 */
export async function attachMissingReference(row: TransactionRow, gateway: PaymentGateway): Promise<AttachOutcome> {
  if (!gateway.singleCall) throw new Error(`Gateway ${gateway.name} cannot search a payment by our id`)
  const search = await gateway.singleCall.findReference({
    transactionId: row.id,
    money: { amount: Number(row.amount), currency: row.currency },
  })
  if (search.result !== 'found') return { outcome: search.result }

  const { externalId, status } = search

  let bound = await recordGatewayReference(row.id, externalId, { unlessFailed: true })
  let recovered: RecoveredStatus | null = null
  if (!bound) {
    // Failed while the gateway was searched. Paid or pending → status and
    // reference in one write (decisions of 30 Dec); otherwise (failed there
    // too, unknown status) the reference alone is kept.
    const current = await findTransactionById(row.id)
    if (current.payment_status === TransactionStatus.failed && current.external_id === null) {
      if ((status === 'succeeded' || status === 'processing') && (await recover(row, externalId, status))) recovered = status
      bound = recovered !== null || (await recordGatewayReference(row.id, externalId))
    }
  }
  if (!bound) {
    Sentry.captureMessage('Gateway reference not attached: the attempt or the reference is already bound', {
      level: 'error',
      extra: { transactionId: row.id, externalId },
    })
    return { outcome: 'mismatch' }
  }

  // Read again: the attempt may have been closed while the gateway was searched.
  const attached = { ...(await findTransactionById(row.id)), external_id: externalId }
  if (recovered) await settleRecoveredAttempt(attached, recovered)
  else if (attached.payment_status === TransactionStatus.failed) {
    Sentry.captureMessage('Gateway payment found for an attempt already failed', {
      level: 'error',
      extra: { transactionId: row.id, externalId, sessionId: row.session_id, gatewayStatus: status },
    })
  }
  return { outcome: 'attached', row: attached }
}

/** A payment we know exists must never be lost silently: a failed write is alerted, then thrown. */
async function recover(row: TransactionRow, externalId: string, status: RecoveredStatus): Promise<boolean> {
  try {
    return await recoverFailedAttempt(row.id, externalId, status)
  } catch (err) {
    Sentry.captureException(safeError(err), { extra: { transactionId: row.id, externalId, sessionId: row.session_id, gatewayStatus: status } })
    throw err
  }
}

/** A single-call attempt closed without a reference (decision of 24 Dec): a late payment on it could not be detected. */
export function reportExpiredWithoutReference(transactionId: string): void {
  console.warn(JSON.stringify({ event: 'attempt_expired_without_reference', transactionId }))
  Sentry.captureMessage('Attempt expired without a gateway reference', { level: 'warning', extra: { transactionId } })
}
