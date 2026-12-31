import * as Sentry from '@sentry/nextjs'
import { safeError } from '@/lib/observability/safe-error'
import { referenceFingerprint } from '@/lib/observability/reference-fingerprint'
import { logEvent } from '@/lib/analytics/events'
import type { TransactionRow } from './idempotence'
import { TransactionStatus } from './types'

const GATEWAY_CODE = /^[a-z0-9_]{1,32}$/

/** Decisions only reachable once the reference was found in OUR database. */
const REFERENCE_FOUND = new Set(['ignored_terminal', 'throttled', 'throttled_deferred', 'throttled_coalesced', 'verified_unchanged', 'unchanged', 'status_written', 'error'])

/**
 * How a webhook's reference may be written in a log or in Sentry (decision of
 * 29 Dec): as is when it is one of ours, as a fingerprint otherwise — anyone
 * can post anything there, a phone number included. A decision not listed
 * above counts as "not found".
 */
export function loggedReference(decision: string, externalId: string | null): { externalId: string | null; externalIdHash?: string } {
  if (externalId === null || REFERENCE_FOUND.has(decision.replace(/^deferred_/, ''))) return { externalId }
  return { externalId: null, externalIdHash: referenceFingerprint(externalId) }
}

export interface WebhookDecisionLine {
  /** What was decided — the verification decisions, plus route- and deferral-level ones (rate_limited, throttled_deferred, deferred_*…). */
  decision: string
  externalId: string | null
  eventName: string | null
  errorName?: string
}

/**
 * Decisions of 21-22 Dec: ONE line per webhook received — and one more for
 * the outcome of a deferred re-check — gateway, gateway id, event name,
 * decision (and the error NAME only). Never the payload, never personal data:
 * the event name and the id are the only body fields copied, the id only when
 * it is one of ours (loggedReference).
 */
export function logWebhookDecision(gateway: string, d: WebhookDecisionLine): void {
  const line = JSON.stringify({
    event: 'webhook_decision',
    gateway: GATEWAY_CODE.test(gateway) ? gateway : 'invalid',
    ...loggedReference(d.decision, d.externalId),
    eventName: d.eventName,
    decision: d.decision,
    ...(d.errorName ? { errorName: d.errorName } : {}),
  })
  if (d.decision === 'error' || d.decision === 'deferred_error') console.warn(line)
  else console.info(line)
}

/**
 * Analytics event for a VERIFIED status write only (webhook or its deferred
 * re-check). A failure never turns a 200 into an error: the transaction is
 * already updated.
 */
export async function emitPaymentEvent(result: { transaction: TransactionRow; newStatus: TransactionStatus }): Promise<void> {
  const { transaction, newStatus } = result
  const type = newStatus === TransactionStatus.succeeded ? 'payment_succeeded' : newStatus === TransactionStatus.failed ? 'payment_failed' : null
  if (!type) return
  try {
    await logEvent({ type, space_id: transaction.space_id, session_id: transaction.session_id, transaction_id: transaction.id })
  } catch (err) {
    Sentry.captureException(safeError(err))
  }
}
