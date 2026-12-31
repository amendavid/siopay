import * as Sentry from '@sentry/nextjs'
import { safeError } from '@/lib/observability/safe-error'
import {
  checkAttemptNow,
  checkSiblingsNow,
  claimAttempt,
  findTransactionByExternalId,
  listSucceededAttempts,
  writeTransactionStatus,
  type RecoveredStatus,
  type ReferencedTransaction,
  type TransactionRow,
} from './idempotence'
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
  transaction: ReferencedTransaction
  newStatus: TransactionStatus
}

/**
 * What a verification decided (decision of 21-22 Dec: explicit outcome, never
 * null) — the webhook route writes it as one webhook_decision line.
 */
export type VerifyDecision = 'ignored_unknown' | 'ignored_terminal' | 'throttled' | 'verified_unchanged' | 'status_written' | 'error'

export type VerifyOutcome =
  | { decision: 'status_written'; transaction: ReferencedTransaction; newStatus: TransactionStatus; errorName?: undefined }
  | { decision: Exclude<VerifyDecision, 'status_written' | 'error' | 'throttled'>; transaction?: undefined; newStatus?: undefined; errorName?: undefined }
  /** retryInMs: time left before this reference's anti-rafale window closes (for the deferred re-check). */
  | { decision: 'throttled'; retryInMs: number; transaction?: undefined; newStatus?: undefined; errorName?: undefined }
  | { decision: 'error'; errorName: string; transaction?: undefined; newStatus?: undefined }

export const SUCCESS_NOT_RECORDED = 'SuccessNotRecorded'

/** A proven payment could not be written: the pass ends here, polling or a webhook tries again. */
export class SuccessNotRecordedError extends Error {
  name = SUCCESS_NOT_RECORDED
  constructor() {
    super('A payment proven by the gateway could not be recorded')
  }
}

const UNCHANGED: VerifyOutcome = { decision: 'verified_unchanged' }
const written = (result: VerifyResult): VerifyOutcome => ({ decision: 'status_written', ...result })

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
/** For a GET made outside verifyAndFetchStatus: it counts in the anti-rafale window. */
export const noteOutboundCheck = (externalId: string): void => void recentChecks.set(externalId, Date.now())

export async function verifyAndFetchStatus(
  externalId: string,
  provider: GatewayStatusProvider,
  minIntervalMs = 5_000,
): Promise<VerifyOutcome> {
  // 1. Anti-rafale: throttle repeated hits for the same reference.
  //    Stamp *before* the DB read so even unknown-reference floods are throttled.
  const lastCheck = recentChecks.get(externalId)
  if (lastCheck !== undefined && Date.now() - lastCheck < minIntervalMs) {
    return { decision: 'throttled', retryInMs: minIntervalMs - (Date.now() - lastCheck) }
  }
  recentChecks.set(externalId, Date.now())

  // 2. Reject unknown references — no outbound call.
  const tx = await findTransactionByExternalId(externalId)
  if (!tx) return { decision: 'ignored_unknown' }

  // 3. Reject already-terminal transactions — no outbound call. `expired` is
  //    not terminal here: only this path (a late webhook) can still resolve it.
  if (TERMINAL.has(tx.payment_status as TransactionStatus)) return { decision: 'ignored_terminal' }

  // Written before the GET (31 Dec): a slower check started earlier, on any
  // instance, can no longer expire this attempt on its older answer.
  const claimed = await claimAttempt(tx.id)
  if (!claimed) return { decision: 'ignored_terminal' }

  // 4. Fetch real status from the gateway. null = no trustworthy status
  //    (amount mismatch, unexpected status), already alerted by the gateway.
  const gatewayResult = await provider.getTransactionStatus(externalId)
  if (!gatewayResult) return { decision: 'error', errorName: 'UnverifiableStatus' }

  return applyGatewayStatus(claimed, gatewayResult)
}

/**
 * Applies an authenticated gateway status to a stored attempt: state machine,
 * compare-and-swap write, one retry on conflict, then the session follows.
 * Shared by verifyAndFetchStatus (webhook / polling) and openPayment, so the
 * status is always written the same way whatever triggered the GET.
 */
export async function applyGatewayStatus(tx: ReferencedTransaction, gatewayResult: GatewayStatus): Promise<VerifyOutcome> {
  const outcome = await writeGatewayStatus(tx, gatewayResult)
  if (outcome.decision === 'status_written') await syncSession(outcome)
  return outcome
}

/**
 * Several attempts of ONE session checked together (decision of 29 Dec): every
 * status is written BEFORE the session follows, so that one report holds every
 * payment. One status that cannot be written never stops the others.
 *
 * `recovered`: attempts already written succeeded in this pass, whose session
 * has not followed yet. `unrecorded`: a success of this pass is already known
 * not to be written. In that case, or if one fails here (decision of 30 Dec),
 * the session does not follow and the pass ends in error: polling or a webhook
 * tries again.
 */
export async function applyGatewayStatuses(
  checks: { attempt: ReferencedTransaction; status: GatewayStatus }[],
  { recovered = [], unrecorded = false }: { recovered?: ReferencedTransaction[]; unrecorded?: boolean } = {},
): Promise<void> {
  const paid = [...recovered]
  let missing = unrecorded
  for (const { attempt, status } of checks) {
    try {
      const outcome = await writeGatewayStatus(attempt, status)
      if (outcome.errorName === SUCCESS_NOT_RECORDED) missing = true
      if (outcome.decision === 'status_written' && outcome.newStatus === TransactionStatus.succeeded) paid.push(outcome.transaction)
    } catch (err) {
      Sentry.captureException(safeError(err), {
        extra: { transactionId: attempt.id, externalId: attempt.external_id, sessionId: attempt.session_id, gatewayStatus: status.status },
      })
    }
  }
  if (missing) throw new SuccessNotRecordedError()
  // One session: it follows once, and every payment is in the report.
  const last = paid.at(-1)
  if (last) await syncSession({ transaction: last, newStatus: TransactionStatus.succeeded })
}

/**
 * The status write alone: the caller makes the session follow. A success that
 * could not be written, whatever the reason, is always the error
 * SUCCESS_NOT_RECORDED, alerted. Nothing is kept in memory: the attempt stays
 * active, and whoever wants to close it asks the gateway again (31 Dec).
 */
async function writeGatewayStatus(tx: ReferencedTransaction, gatewayResult: GatewayStatus): Promise<VerifyOutcome> {
  if (gatewayResult.status !== 'succeeded') return tryWriteGatewayStatus(tx, gatewayResult)
  let outcome: VerifyOutcome
  try {
    outcome = await tryWriteGatewayStatus(tx, gatewayResult)
  } catch (err) {
    Sentry.captureException(safeError(err), { extra: { transactionId: tx.id, externalId: tx.external_id, currentStatus: tx.payment_status } })
    outcome = { decision: 'error', errorName: SUCCESS_NOT_RECORDED }
  }
  if (outcome.decision !== 'error') return outcome
  await reportUnrecordedSuccess(tx, tx.external_id)
  return { decision: 'error', errorName: SUCCESS_NOT_RECORDED }
}

/**
 * Alerts, then makes the attempt due for the next polling run. That write also
 * changes its version: a check in flight elsewhere, on an older "pending"
 * answer, can no longer expire it.
 */
export async function reportUnrecordedSuccess(tx: TransactionRow, externalId: string): Promise<void> {
  Sentry.captureMessage('Payment proven by the gateway but not recorded: to be tried again', {
    level: 'error',
    extra: { transactionId: tx.id, externalId, sessionId: tx.session_id },
  })
  try {
    await checkAttemptNow(tx.id)
  } catch (err) {
    Sentry.captureException(safeError(err), { extra: { transactionId: tx.id } })
  }
}

async function tryWriteGatewayStatus(tx: ReferencedTransaction, gatewayResult: GatewayStatus): Promise<VerifyOutcome> {
  // The reported method is stored whatever the status does, and never
  // influences it: a failure to store it must not block the payment.
  try {
    await recordReportedMethod(tx, gatewayResult.reportedMethod)
  } catch (err) {
    Sentry.captureException(safeError(err), { extra: { transactionId: tx.id, externalId: tx.external_id } })
  }

  const writeOptions = gatewayResult.status === 'failed' ? { failureReason: gatewayResult.failureReason } : {}
  const scope = tx.gateway_credential_id ?? undefined

  const event = toTransactionEvent(tx.payment_status as TransactionStatus, gatewayResult.status)
  if (!event) return UNCHANGED

  // 5-6. writeTransactionStatus validates the transition AND does the CAS write.
  let next: TransactionStatus | null
  try {
    next = await writeTransactionStatus(tx.id, tx.payment_status as TransactionStatus, event, writeOptions)
  } catch (err) {
    // Illegal transition (e.g. processing → start_processing): log, silent 200.
    Sentry.captureException(safeError(err), { extra: { externalId: tx.external_id, currentStatus: tx.payment_status } })
    return { decision: 'error', errorName: 'InvalidTransition' }
  }

  // CAS missed — retry once on concurrent conflict.
  if (next === null) {
    const refreshed = await findTransactionByExternalId(tx.external_id, scope)
    if (!refreshed) return UNCHANGED
    if (TERMINAL.has(refreshed.payment_status as TransactionStatus)) {
      if (refreshed.payment_status === TransactionStatus.failed && gatewayResult.status === 'succeeded') reportPaymentOnFailedAttempt(refreshed)
      return UNCHANGED
    }

    // The concurrent writer may have moved the row (e.g. to expired):
    // re-derive the event from the refreshed status.
    const retryEvent = toTransactionEvent(refreshed.payment_status as TransactionStatus, gatewayResult.status)
    if (!retryEvent) return UNCHANGED

    try {
      next = await writeTransactionStatus(refreshed.id, refreshed.payment_status as TransactionStatus, retryEvent, writeOptions)
    } catch (err) {
      Sentry.captureException(safeError(err), { extra: { externalId: tx.external_id, currentStatus: refreshed.payment_status } })
      return { decision: 'error', errorName: 'InvalidTransition' }
    }
    // Moved twice under us: a success must not be taken for written.
    if (next === null) return gatewayResult.status === 'succeeded' ? { decision: 'error', errorName: SUCCESS_NOT_RECORDED } : UNCHANGED

    if (retryEvent === 'late_webhook_succeeded') reportPaymentOnClosedAttempt(refreshed, next)
    return written({ transaction: refreshed, newStatus: next })
  }

  if (event === 'late_webhook_succeeded') reportPaymentOnClosedAttempt(tx, next)
  return written({ transaction: tx, newStatus: next })
}

/** Double payments already reported by this instance, by their attempts. */
const reportedDoublePayments = new Set<string>()

/**
 * Several attempts of one session succeeded: every payment is already
 * recorded (a session carries several attempts, none is ever blocked), the
 * session went to reussie once. The buyer may have paid twice — reported with
 * every id needed to reconcile, never the gateway payloads.
 */
async function reportDoublePayment(tx: ReferencedTransaction, sessionWasPaid: boolean): Promise<void> {
  let attempts: { id: string; external_id: string }[]
  try {
    attempts = await listSucceededAttempts(tx.session_id)
  } catch (err) {
    // Without the list a double payment could go unseen: alerted either way.
    Sentry.captureException(safeError(err), { extra: { transactionId: tx.id, sessionId: tx.session_id } })
    attempts = [{ id: tx.id, external_id: tx.external_id }]
  }
  // The session may only follow now although another attempt was recorded paid
  // in an earlier pass (30 Dec): counted from the attempts, not the session.
  if (!sessionWasPaid && attempts.length < 2) return
  // Two passes at the same time both see it: the same payments are reported once per instance.
  const payments = attempts.map((a) => a.id).join()
  if (attempts.length > 1 && reportedDoublePayments.has(payments)) return
  reportedDoublePayments.add(payments)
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
function reportPaymentOnClosedAttempt(tx: ReferencedTransaction, status: TransactionStatus): void {
  const fields = { transactionId: tx.id, externalId: tx.external_id, status }
  console.warn(JSON.stringify({ event: 'payment_on_closed_attempt', ...fields }))
  Sentry.captureMessage('Payment received on an already closed attempt', { level: 'warning', extra: fields })
}

/**
 * An attempt failed without a reference turned out to have a payment, and just
 * left `failed` (recoverFailedAttempt, decisions of 30 Dec). Always alerted.
 * Paid: the session follows as for any success — already paid means a double
 * payment, reported as usual. Pending: nothing else, the attempt is active again.
 */
export async function settleRecoveredAttempt(tx: ReferencedTransaction, status: RecoveredStatus, options: { syncSession: boolean; unknownStatus?: boolean }): Promise<void> {
  const fields = { transactionId: tx.id, externalId: tx.external_id, sessionId: tx.session_id, status }
  console.warn(JSON.stringify({ event: 'payment_recovered_on_failed_attempt', ...fields }))
  Sentry.captureMessage(
    status === 'succeeded'
      ? 'Payment found on an attempt failed without a reference: recorded as succeeded'
      : options.unknownStatus
        ? 'Payment of unknown status found on an attempt failed without a reference: active again'
        : 'Pending payment found on an attempt failed without a reference: active again',
    { level: 'error', extra: fields },
  )
  if (options.syncSession) await syncSession({ transaction: tx, newStatus: status })
}

/** An attempt failed WITH its reference is final: the payment cannot be recorded, so a human must know. Ids only. */
function reportPaymentOnFailedAttempt(tx: ReferencedTransaction): void {
  const fields = { transactionId: tx.id, externalId: tx.external_id, sessionId: tx.session_id }
  console.warn(JSON.stringify({ event: 'payment_on_failed_attempt', ...fields }))
  Sentry.captureMessage('Payment succeeded on an attempt already failed: not recorded', { level: 'error', extra: fields })
}

/**
 * A successful attempt closes its checkout session (reussie). A failed one
 * leaves it untouched — still `ouverte`, so the buyer can retry.
 *
 * Then the other active attempts of the paid session are checked at the next
 * polling run, each expired only after a GET (decision of 31 Dec) — also when
 * the session was already reussie.
 */
async function syncSession(result: VerifyResult): Promise<void> {
  if (result.newStatus !== TransactionStatus.succeeded) return

  try {
    const session = await markSessionSucceeded(result.transaction.session_id)
    await reportDoublePayment(result.transaction, session.alreadySucceeded)
  } catch (err) {
    // The transaction is already succeeded — never undo it; alert instead.
    Sentry.captureException(safeError(err), {
      extra: { transactionId: result.transaction.id, sessionId: result.transaction.session_id },
    })
    return
  }

  // A failure never undoes the success: the siblings keep their own schedule.
  const { id, session_id } = result.transaction
  try {
    await checkSiblingsNow(session_id, id)
  } catch (err) {
    Sentry.captureException(safeError(err), { extra: { sessionId: session_id, succeededTransactionId: id } })
  }
}
