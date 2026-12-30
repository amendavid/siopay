import * as Sentry from '@sentry/nextjs'
import { safeError } from '@/lib/observability/safe-error'
import { createServerClient } from '@/lib/db/client'
import type { PaymentGateway } from './gateway'
import { loadGateway as loadRegisteredGateway } from './gateways'
import { findTransactionById, writeTransactionStatus } from './idempotence'
import { attachMissingReference, reportExpiredWithoutReference } from './missing-reference'
import { SessionStatus, TransactionStatus } from './types'
import { isSuccessUnrecorded } from './unrecorded-success'
import { verifyAndFetchStatus } from './verify-transaction'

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
 * One check of one attempt: reserve it (CAS on next_poll_at), GET through
 * verifyAndFetchStatus — unchanged, with every S3 guard and the CAS write of
 * the status — then schedule the next check or stop in `expired`.
 */
export async function pollAttempt(attempt: DueAttempt, deps: PollDeps = defaultDeps): Promise<PollOutcome> {
  const db = createServerClient()

  // Reservation: only the run that moves next_poll_at from the value it read
  // checks this attempt; an overlapping run (other instance, late trigger)
  // gets 0 rows and skips. select('id') + length, never count (PostgREST).
  const { data: claimed, error: claimError } = await db
    .from('transactions')
    .update({ next_poll_at: new Date(Date.now() + POLL_LEASE_MS).toISOString() })
    .eq('id', attempt.id)
    .eq('next_poll_at', attempt.next_poll_at)
    .in('payment_status', ACTIVE)
    .select('id')
  if (claimError) throw claimError
  if (!claimed || claimed.length === 0) return 'skipped'

  // Missing reference (decisions of 24 Dec): searched at the gateway by our id
  // BEFORE anything else, even for an attempt about to expire because its
  // session is paid. Found → the usual verification below.
  let externalId = attempt.external_id
  let settled = true // false: the gateway gave no trustworthy answer this time
  if (externalId === null) {
    try {
      const found = await attachMissingReference(await findTransactionById(attempt.id), await deps.loadGateway(attempt.credential))
      if (found.outcome === 'attached') externalId = found.row.external_id
    } catch {
      settled = false
      console.warn(JSON.stringify({ event: 'payment_reference_search_failed', transactionId: attempt.id }))
    }
  }

  // Defence in depth (decision of 21-22 Dec): an active attempt of a session
  // already reussie is expired WITHOUT any GET — in case the expiry done when
  // the session was paid failed. Never re-checked afterwards: only a late
  // webhook can still resolve it. A single-call attempt is verified first
  // (below): its reference may have just been found, on a payment nobody saw.
  const singleCall = attempt.external_id === null || attempt.initiation_mode === 'single_call'
  // Never without a GET when a payment is already proven on it (30 Dec).
  if (!singleCall && !isSuccessUnrecorded(attempt.id)) {
    const paidSession = await expireIfSessionPaid(db, attempt.id, externalId)
    if (paidSession) return paidSession
  }

  // Interval 0: the cadence is held by next_poll_at in the database, not by
  // the in-memory anti-rafale (not shared between instances).
  const provider = {
    getTransactionStatus: async (externalId: string) => (await deps.loadGateway(attempt.credential)).getTransactionStatus(externalId),
  }
  try {
    if (externalId !== null) {
      const { decision } = await verifyAndFetchStatus(externalId, provider, 0)
      if (decision === 'error') settled = false
    }
  } catch {
    settled = false
    // Gateway unreachable (or credentials unusable): the check still counts
    // toward N, so an attempt can never stay active forever. Ids only.
    console.warn(JSON.stringify({ event: 'payment_poll_get_failed', transactionId: attempt.id, externalId }))
  }
  // Paid, proven, but not written (decision of 30 Dec): never expired, not even
  // at the last check, and this check does not count. The reservation above is
  // left as is, so the attempt is due again when it ends.
  if (isSuccessUnrecorded(attempt.id)) return 'error'
  if (singleCall && settled) {
    const paidSession = await expireIfSessionPaid(db, attempt.id, externalId)
    if (paidSession) return paidSession
  }

  const { data: current, error: readError } = await db
    .from('transactions')
    .select('payment_status')
    .eq('id', attempt.id)
    .single()
  if (readError) throw readError
  const status = current.payment_status as TransactionStatus
  if (!ACTIVE.includes(status as (typeof ACTIVE)[number])) return 'resolved'

  const checks = attempt.poll_count + 1
  if (checks >= POLL_MAX_CHECKS) {
    await updateSchedule(db, attempt.id, { poll_count: checks })
    // CAS like every status write: null means another writer moved it first.
    const moved = await writeTransactionStatus(attempt.id, status, 'expire')
    if (moved && externalId === null) reportExpiredWithoutReference(attempt.id)
    return moved ? 'expired' : 'resolved'
  }

  // Next check relative to creation; never in the past after an outage.
  const planned = new Date(attempt.created_at).getTime() + POLL_SCHEDULE_MINUTES[checks] * MINUTE
  await updateSchedule(db, attempt.id, { poll_count: checks, next_poll_at: new Date(Math.max(planned, Date.now())).toISOString() })
  return 'rescheduled'
}

/** 'expired' / 'resolved' when the session is already reussie; null otherwise (normal check). */
async function expireIfSessionPaid(
  db: ReturnType<typeof createServerClient>,
  id: string,
  externalId: string | null,
): Promise<'expired' | 'resolved' | null> {
  const { data, error } = await db
    .from('transactions')
    .select('payment_status, session_id, checkout_sessions!inner(status)')
    .eq('id', id)
    .single()
  if (error) throw error
  const status = data.payment_status as TransactionStatus
  if (data.checkout_sessions.status !== SessionStatus.reussie || !ACTIVE.includes(status as (typeof ACTIVE)[number])) return null

  const moved = await writeTransactionStatus(id, status, 'expire')
  if (!moved) return 'resolved' // a concurrent writer resolved it first
  console.warn(JSON.stringify({ event: 'sibling_expired_by_polling', sessionId: data.session_id, transactionId: id, externalId }))
  if (externalId === null) reportExpiredWithoutReference(id)
  return 'expired'
}

async function updateSchedule(
  db: ReturnType<typeof createServerClient>,
  id: string,
  values: { poll_count: number; next_poll_at?: string },
): Promise<void> {
  const { error } = await db.from('transactions').update(values).eq('id', id)
  if (error) throw error
}
