import * as Sentry from '@sentry/nextjs'
import { findTransactionByExternalId, listSucceededAttempts, writeTransactionStatus, type TransactionRow } from './idempotence'
import { recordReportedMethod } from './reported-method'
import { markSessionSucceeded } from './session-status'
import type { TransactionEvent } from './transaction-state-machine'
import { TransactionStatus, type FailureReason } from './types'

// A failed status always carries its normalized reason — writeTransactionStatus
// writes both columns in the same UPDATE.
export type GatewayStatus = (
  | { status: 'processing' | 'succeeded' }
  | { status: 'failed'; failureReason: FailureReason }
) & {
  /** Raw method identifier reported by the gateway — informational, never validates. */
  reportedMethod?: string
}

export interface GatewayStatusProvider {
  getTransactionStatus(externalId: string): Promise<GatewayStatus | null>
}

export interface VerifyResult {
  transaction: TransactionRow
  newStatus: TransactionStatus
}

/**
 * Maps a gateway-reported status to the state machine event, based on the
 * CURRENT stored status: from `expired`, only the late_webhook_* events are
 * legal. Returns null when there is nothing to apply: the gateway reports the
 * status already stored (redundant check, e.g. processing → processing), or
 * an expired transaction the gateway still reports as in progress.
 *
 * Filtering no-ops here keeps writeTransactionStatus strict: anything it
 * rejects is a genuinely invalid transition, worth a Sentry alert.
 */
function toTransactionEvent(
  currentStatus: TransactionStatus,
  gatewayStatus: GatewayStatus['status'],
): TransactionEvent | null {
  // A redundant event is not an error (same principle as creation idempotence).
  if (gatewayStatus === currentStatus) return null

  if (currentStatus === TransactionStatus.expired) {
    switch (gatewayStatus) {
      case 'processing':
        return null
      case 'succeeded':
        return 'late_webhook_succeeded'
      case 'failed':
        return 'late_webhook_failed'
    }
  }

  switch (gatewayStatus) {
    case 'processing':
      return 'start_processing'
    case 'succeeded':
      return 'payment_succeeded'
    case 'failed':
      return 'payment_failed'
  }
}

const TERMINAL: ReadonlySet<TransactionStatus> = new Set([
  TransactionStatus.succeeded,
  TransactionStatus.failed,
])

// Anti-rafale store: externalId → timestamp of last outbound call
const recentChecks = new Map<string, number>()

export async function verifyAndFetchStatus(
  externalId: string,
  provider: GatewayStatusProvider,
  minIntervalMs = 5_000,
): Promise<VerifyResult | null> {
  // 1. Anti-rafale: throttle repeated hits for the same reference.
  //    Stamp *before* the DB read so even unknown-reference floods are throttled.
  const lastCheck = recentChecks.get(externalId)
  if (lastCheck !== undefined && Date.now() - lastCheck < minIntervalMs) {
    return null
  }
  recentChecks.set(externalId, Date.now())

  // 2. Reject unknown references — no outbound call.
  const tx = await findTransactionByExternalId(externalId)
  if (!tx) return null

  // 3. Reject already-terminal transactions — no outbound call.
  if (TERMINAL.has(tx.payment_status as TransactionStatus)) return null

  // 4. Fetch real status from the gateway.
  const gatewayResult = await provider.getTransactionStatus(externalId)
  if (!gatewayResult) return null

  return applyGatewayStatus(tx, gatewayResult)
}

/**
 * Applies an authenticated gateway status to a stored attempt: state machine,
 * compare-and-swap write, one retry on conflict, then the session follows.
 * Shared by verifyAndFetchStatus (webhook / polling) and openPayment, so the
 * status is always written the same way whatever triggered the GET.
 */
export async function applyGatewayStatus(tx: TransactionRow, gatewayResult: GatewayStatus): Promise<VerifyResult | null> {
  // The reported method is stored whatever the status does, and never
  // influences it: a failure to store it must not block the payment.
  try {
    await recordReportedMethod(tx, gatewayResult.reportedMethod)
  } catch (err) {
    Sentry.captureException(err, { extra: { transactionId: tx.id, externalId: tx.external_id } })
  }

  const writeOptions = gatewayResult.status === 'failed' ? { failureReason: gatewayResult.failureReason } : {}
  const scope = tx.gateway_credential_id ?? undefined

  const event = toTransactionEvent(tx.payment_status as TransactionStatus, gatewayResult.status)
  if (!event) return null

  // 5-6. writeTransactionStatus validates the transition AND does the CAS write.
  let next: TransactionStatus | null
  try {
    next = await writeTransactionStatus(tx.id, tx.payment_status as TransactionStatus, event, writeOptions)
  } catch (err) {
    // Illegal transition (e.g. processing → start_processing): log, silent 200.
    Sentry.captureException(err, { extra: { externalId: tx.external_id, currentStatus: tx.payment_status } })
    return null
  }

  // CAS missed — retry once on concurrent conflict.
  if (next === null) {
    const refreshed = await findTransactionByExternalId(tx.external_id, scope)
    if (!refreshed || TERMINAL.has(refreshed.payment_status as TransactionStatus)) return null

    // The concurrent writer may have moved the row (e.g. to expired):
    // re-derive the event from the refreshed status.
    const retryEvent = toTransactionEvent(refreshed.payment_status as TransactionStatus, gatewayResult.status)
    if (!retryEvent) return null

    try {
      next = await writeTransactionStatus(refreshed.id, refreshed.payment_status as TransactionStatus, retryEvent, writeOptions)
    } catch {
      return null
    }
    if (next === null) return null

    if (retryEvent === 'late_webhook_succeeded') reportPaymentOnClosedAttempt(refreshed, next)
    return syncSession({ transaction: refreshed, newStatus: next })
  }

  if (event === 'late_webhook_succeeded') reportPaymentOnClosedAttempt(tx, next)
  return syncSession({ transaction: tx, newStatus: next })
}

/**
 * Several attempts of one session succeeded: every payment is already
 * recorded (a session carries several attempts, none is ever blocked), the
 * session went to reussie once. The buyer may have paid twice — reported with
 * every id needed to reconcile, never the gateway payloads.
 */
async function reportDoublePayment(tx: TransactionRow): Promise<void> {
  let attempts: { id: string; external_id: string }[]
  try {
    attempts = await listSucceededAttempts(tx.session_id)
  } catch {
    attempts = [{ id: tx.id, external_id: tx.external_id }]
  }
  const fields = {
    sessionId: tx.session_id,
    transactionIds: attempts.map((a) => a.id),
    externalIds: attempts.map((a) => a.external_id),
  }
  console.warn(JSON.stringify({ event: 'double_payment_on_session', ...fields }))
  Sentry.captureMessage('Several successful attempts on one checkout session', { level: 'warning', extra: fields })
}

/**
 * A payment landing on an attempt we had already closed (expired) is recorded
 * — the buyer did pay — but never silently: the session may hold another
 * attempt, so a human must be able to spot a possible double charge. Ids and
 * status only, never the gateway payload.
 */
function reportPaymentOnClosedAttempt(tx: TransactionRow, status: TransactionStatus): void {
  const fields = { transactionId: tx.id, externalId: tx.external_id, status }
  console.warn(JSON.stringify({ event: 'payment_on_closed_attempt', ...fields }))
  Sentry.captureMessage('Payment received on an already closed attempt', { level: 'warning', extra: fields })
}

/**
 * A successful attempt closes its checkout session (reussie). A failed one
 * leaves it untouched — still `ouverte`, so the buyer can retry.
 */
async function syncSession(result: VerifyResult): Promise<VerifyResult> {
  if (result.newStatus !== TransactionStatus.succeeded) return result

  try {
    const session = await markSessionSucceeded(result.transaction.session_id)
    if (session.alreadySucceeded) await reportDoublePayment(result.transaction)
  } catch (err) {
    // The transaction is already succeeded — never undo it; alert instead.
    Sentry.captureException(err, {
      extra: { transactionId: result.transaction.id, sessionId: result.transaction.session_id },
    })
  }
  return result
}
