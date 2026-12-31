import * as Sentry from '@sentry/nextjs'
import { safeError } from '@/lib/observability/safe-error'
import { createServerClient } from '@/lib/db/client'
import type { PaymentGateway } from './gateway'
import { loadGateway as loadRegisteredGateway } from './gateways'
import { ATTEMPT_COLUMNS, writeTransactionStatus, type ReferencedTransaction, type TransactionRow } from './idempotence'
import { attachMissingReference, reportExpiredWithoutReference } from './missing-reference'
import { SessionStatus, TransactionStatus } from './types'
import { recordReportedMethod } from './reported-method'
import { applyGatewayStatus, noteOutboundCheck, SUCCESS_NOT_RECORDED, SuccessNotRecordedError, type GatewayStatus } from './verify-transaction'

/**
 * Autonomous polling. A webhook is only a signal and may never come, so every
 * active attempt is re-checked server-side until a definitive status, or
 * stopped in `expired` after N checks — from then on only a late webhook can
 * resolve it (S3 state machine). The trigger (pg_cron + pg_net today, Inngest
 * in S10) only calls pollDueAttempts; the logic lives here.
 */

/** Minutes after creation of each check; N = its length. Failed GETs count. */
export const POLL_SCHEDULE_MINUTES = [1, 2, 3, 5, 10, 15, 30] as const
const POLL_MAX_CHECKS = POLL_SCHEDULE_MINUTES.length
/** How long a run keeps an attempt reserved while it checks it. */
const POLL_LEASE_MS = 2 * 60_000
/** Oldest due check later than this → the trigger is probably down. */
const POLL_LATE_ALERT_MS = 10 * 60_000
const DEFAULT_BATCH = 50
const DEFAULT_CONCURRENCY = 5

const ACTIVE = [TransactionStatus.pending, TransactionStatus.processing]
const MINUTE = 60_000

export interface PollDeps {
  loadGateway: (credential: { id: string; gateway: string }) => Promise<PaymentGateway>
}

export interface DueAttempt {
  id: string
  /** Null: single-call attempt whose reference is missing — searched before anything else. */
  external_id: string | null
  /** Frozen on the attempt (0040); absent = create_then_capture. */
  initiation_mode?: string
  poll_count: number
  next_poll_at: string
  created_at: string
  credential: { id: string; gateway: string }
}

export type PollOutcome = 'skipped' | 'resolved' | 'rescheduled' | 'expired' | 'error'

export interface PollSummary {
  selected: number
  checked: number
  skipped: number
  resolved: number
  rescheduled: number
  expired: number
  errors: number
  /** How late the oldest due check was when the run started (0 if none). */
  lateByMs: number
}

const defaultDeps: PollDeps = { loadGateway: loadRegisteredGateway }

/**
 * One run: every active attempt whose check is due, all sessions, oldest
 * first, in bounded batches. `credentialIds` restricts the run (tests only
 * touch their own attempts — the remote DB is also production).
 */
export async function pollDueAttempts(
  opts: { deps?: PollDeps; limit?: number; concurrency?: number; credentialIds?: string[] } = {},
): Promise<PollSummary> {
  const deps = opts.deps ?? defaultDeps
  const db = createServerClient()
  const now = Date.now()

  let query = db
    .from('transactions')
    .select('id, external_id, initiation_mode, poll_count, next_poll_at, created_at, gateway_credentials!inner(id, gateway)')
    .in('payment_status', ACTIVE)
    .lte('next_poll_at', new Date(now).toISOString())
    .order('next_poll_at')
    .limit(opts.limit ?? DEFAULT_BATCH)
  if (opts.credentialIds) query = query.in('gateway_credential_id', opts.credentialIds)
  const { data, error } = await query
  if (error) throw error

  const due: DueAttempt[] = data.map(({ gateway_credentials, ...row }) => ({ ...row, credential: gateway_credentials }))
  const lateByMs = due.length ? Math.max(0, now - new Date(due[0].next_poll_at).getTime()) : 0
  if (lateByMs > POLL_LATE_ALERT_MS) {
    const fields = { lateByMinutes: Math.round(lateByMs / MINUTE), due: due.length }
    console.warn(JSON.stringify({ event: 'payment_polling_late', ...fields }))
    Sentry.captureMessage('Payment polling is running late: the trigger may be down', { level: 'warning', extra: fields })
  }

  const summary: PollSummary = { selected: due.length, checked: 0, skipped: 0, resolved: 0, rescheduled: 0, expired: 0, errors: 0, lateByMs }
  const queue = [...due]
  const worker = async () => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      let outcome: PollOutcome
      try {
        outcome = await pollAttempt(next, deps)
      } catch (err) {
        // One broken attempt must not stop the others; ids only.
        Sentry.captureException(safeError(err), { extra: { transactionId: next.id, externalId: next.external_id } })
        outcome = 'error'
      }
      if (outcome === 'error') summary.errors++
      else if (outcome === 'skipped') summary.skipped++
      else {
        summary.checked++
        summary[outcome]++
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(opts.concurrency ?? DEFAULT_CONCURRENCY, due.length) }, worker))
  return summary
}

/**
 * One check of one attempt: reserve it (CAS on next_poll_at), ask the gateway,
 * write what it says, then schedule the next check or stop in `expired`.
 *
 * An attempt is expired here and nowhere else (decision of 31 Dec): at the last
 * check, or as soon as its session is paid by another attempt — always just
 * after a GET (or the search by our id when it has no reference), and only if
 * nobody checked or wrote it since that GET started. Nothing is remembered from
 * one pass to the next.
 */
export async function pollAttempt(attempt: DueAttempt, deps: PollDeps = defaultDeps): Promise<PollOutcome> {
  const db = createServerClient()

  // Reservation: only the run that moves next_poll_at from the value it read
  // checks this attempt; an overlapping run (other instance, late trigger)
  // gets 0 rows and skips. select + length, never count (PostgREST). The row
  // returned carries its version: this write comes before the GET.
  const lease = new Date(Date.now() + POLL_LEASE_MS).toISOString()
  const { data: claimed, error: claimError } = await db
    .from('transactions')
    .update({ next_poll_at: lease })
    .eq('id', attempt.id)
    .eq('next_poll_at', attempt.next_poll_at)
    .in('payment_status', ACTIVE)
    .select(ATTEMPT_COLUMNS)
  if (claimError) throw claimError
  if (!claimed || claimed.length === 0) return 'skipped'
  let row = claimed[0] as TransactionRow

  const checks = attempt.poll_count + 1
  const lastCheck = checks >= POLL_MAX_CHECKS
  const sessionPaid = await isSessionPaid(db, row.session_id)

  // Missing reference (decisions of 24 Dec): searched at the gateway by our id
  // BEFORE anything else, even for an attempt about to expire because its
  // session is paid.
  let answer: GatewayStatus | null = null
  let settled = true // false: the gateway gave no trustworthy answer this time
  if (row.external_id === null) {
    try {
      const found = await attachMissingReference(row, await deps.loadGateway(attempt.credential))
      if (found.outcome === 'attached') {
        row = found.row
        if (!ACTIVE.includes(row.payment_status as (typeof ACTIVE)[number])) return 'resolved'
        if (found.status === 'succeeded') answer = { status: 'succeeded' }
      }
      // A payment carries our id but does not match (31 Dec): no usable answer.
      if (found.outcome === 'mismatch') settled = false
    } catch (err) {
      // Paid, but not written: never expired, and this check does not count.
      if (err instanceof SuccessNotRecordedError) return 'error'
      settled = false
      console.warn(JSON.stringify({ event: 'payment_reference_search_failed', transactionId: attempt.id }))
    }
  }

  const externalId = row.external_id
  if (externalId !== null) {
    const referenced: ReferencedTransaction = { ...row, external_id: externalId }
    try {
      if (!answer) {
        // The cadence is held by next_poll_at in the database, not by the
        // in-memory anti-rafale; this GET still counts in its window.
        noteOutboundCheck(externalId)
        answer = await (await deps.loadGateway(attempt.credential)).getTransactionStatus(externalId)
      }
      if (!answer) settled = false
      // Still pending and about to be closed: nothing is written before the
      // expiry, which must follow this GET directly.
      else if (answer.status !== 'processing' || !(lastCheck || sessionPaid)) {
        const { errorName } = await applyGatewayStatus(referenced, answer)
        if (errorName === SUCCESS_NOT_RECORDED) return 'error'
        if (errorName) settled = false
      }
    } catch {
      settled = false
      // Gateway unreachable (or credentials unusable): the check still counts
      // toward N, so an attempt can never stay active forever. Ids only.
      console.warn(JSON.stringify({ event: 'payment_poll_get_failed', transactionId: attempt.id, externalId }))
    }
    if (settled && answer && answer.status !== 'processing') return 'resolved'
  }

  // The session of another payment closes this attempt only on a clear answer;
  // the last check closes it anyway (a failed GET counts, 8 Dec).
  if (lastCheck || (sessionPaid && settled)) {
    const moved = await writeTransactionStatus(attempt.id, row.payment_status, 'expire', { version: row.updated_at })
    if (!moved) return afterMissedExpiry(db, attempt.id, lease)
    if (lastCheck) await updateSchedule(db, attempt.id, lease, { poll_count: checks })
    if (sessionPaid) console.warn(JSON.stringify({ event: 'sibling_expired_by_polling', sessionId: row.session_id, transactionId: attempt.id, externalId }))
    if (externalId === null) reportExpiredWithoutReference(attempt.id)
    if (answer?.reportedMethod) await keepReportedMethod(row, answer.reportedMethod)
    return 'expired'
  }

  // Next check relative to creation; never in the past after an outage.
  const planned = new Date(attempt.created_at).getTime() + POLL_SCHEDULE_MINUTES[checks] * MINUTE
  await updateSchedule(db, attempt.id, lease, { poll_count: checks, next_poll_at: new Date(Math.max(planned, Date.now())).toISOString() })
  return (await isActive(db, attempt.id)) ? 'rescheduled' : 'resolved'
}

/** Another request checked or wrote the attempt after our GET started: its answer may be newer than ours, so nothing is decided and the next run asks again. */
async function afterMissedExpiry(db: Db, id: string, lease: string): Promise<PollOutcome> {
  if (!(await isActive(db, id))) return 'resolved'
  await updateSchedule(db, id, lease, { next_poll_at: new Date().toISOString() })
  return 'rescheduled'
}

type Db = ReturnType<typeof createServerClient>

async function isActive(db: Db, id: string): Promise<boolean> {
  const { data, error } = await db.from('transactions').select('payment_status').eq('id', id).single()
  if (error) throw error
  return ACTIVE.includes(data.payment_status as (typeof ACTIVE)[number])
}

async function isSessionPaid(db: Db, sessionId: string): Promise<boolean> {
  const { data, error } = await db.from('checkout_sessions').select('status').eq('id', sessionId).single()
  if (error) throw error
  return data.status === SessionStatus.reussie
}

/** Informational: a failure to store it changes nothing. */
async function keepReportedMethod(row: TransactionRow, reportedMethod: string): Promise<void> {
  try {
    await recordReportedMethod(row, reportedMethod)
  } catch (err) {
    Sentry.captureException(safeError(err), { extra: { transactionId: row.id, externalId: row.external_id } })
  }
}

/** Only while this run still holds the reservation: a check asked for meanwhile ("now") is kept. */
async function updateSchedule(db: Db, id: string, lease: string, values: { poll_count?: number; next_poll_at?: string }): Promise<void> {
  const { error } = await db.from('transactions').update(values).eq('id', id).eq('next_poll_at', lease)
  if (error) throw error
}
