import { createServerClient } from '@/lib/db/client'
import { transitionTransaction, type TransactionEvent } from './transaction-state-machine'
import type { CaptureStrategy } from './capture-strategy'
import { TransactionStatus, type FailureReason } from './types'

export interface TransactionRow {
  id: string
  session_id: string
  space_id: string
  /** Null only for a single-call attempt whose reference is not known yet (0040). */
  external_id: string | null
  gateway_credential_id: string | null
  payment_status: TransactionStatus
  amount: number
  currency: string
  /** Frozen at creation; reopen, polling and webhook read it, never the config. */
  capture_strategy?: string | null
  /** Normalised cause of a failed attempt (FailureReason), null otherwise. */
  failure_reason?: string | null
  /**
   * Set by the database on EVERY write of the row: its version. Every check
   * writes the row before its GET (claimAttempt), so a decision taken on that
   * GET applies only if nobody checked or wrote the attempt since (31 Dec).
   */
  updated_at?: string
  created_at?: string
}

/** An attempt the gateway can be asked about: its reference is known. */
export type ReferencedTransaction = TransactionRow & { external_id: string }

export const ATTEMPT_COLUMNS =
  'id, session_id, space_id, external_id, gateway_credential_id, payment_status, amount, currency, capture_strategy, failure_reason, updated_at, created_at' as const

export async function findTransactionById(id: string): Promise<TransactionRow> {
  const db = createServerClient()
  const { data, error } = await db.from('transactions').select(ATTEMPT_COLUMNS).eq('id', id).single()
  if (error) throw error
  return data as TransactionRow
}

/**
 * Single-call attempt (decision of 24 Dec): the row is written BEFORE the
 * request, without a reference. A plain INSERT — the same click sent twice
 * fails here, on the (session_id, attempt_key) index, before any phone rings.
 */
export async function insertSingleCallAttempt(attempt: {
  id: string
  attempt_key: string
  capture_strategy: CaptureStrategy
  payment_method_id: string | null
  session_id: string
  space_id: string
  gateway_credential_id: string
  amount: number
  currency: string
}): Promise<TransactionRow> {
  const db = createServerClient()
  const { data, error } = await db
    .from('transactions')
    .insert({ ...attempt, external_id: null, initiation_mode: 'single_call', payment_status: 'pending' })
    .select(ATTEMPT_COLUMNS)
    .single()
  if (error) throw error
  return data as TransactionRow
}

/**
 * Writes the gateway reference of a single-call attempt, once: only while it
 * is missing, whatever the status (an attempt expired meanwhile still needs it
 * for a late webhook). True when the attempt carries THIS reference afterwards;
 * false when it carries another one, or when the reference is already bound to
 * another attempt.
 *
 * `unlessFailed` leaves a failed attempt without its reference, in the same
 * UPDATE: that is what recoverFailedAttempt relies on.
 */
export async function recordGatewayReference(transactionId: string, externalId: string, options: { unlessFailed?: boolean } = {}): Promise<boolean> {
  return (await bindGatewayReference(transactionId, externalId, options)) !== null
}

/** Same as recordGatewayReference, but gives the attempt as the write left it; null when it is not bound to this reference. */
export async function bindGatewayReference(
  transactionId: string,
  externalId: string,
  options: { unlessFailed?: boolean } = {},
): Promise<ReferencedTransaction | null> {
  const db = createServerClient()
  let query = db.from('transactions').update({ external_id: externalId }).eq('id', transactionId).is('external_id', null)
  if (options.unlessFailed) query = query.neq('payment_status', TransactionStatus.failed)
  const { data, error } = await query.select(ATTEMPT_COLUMNS)
  if (error) {
    if (error.code === '23505') return null
    throw error
  }
  const row = data.length > 0 ? (data[0] as TransactionRow) : await findTransactionById(transactionId)
  return row.external_id === externalId ? (row as ReferencedTransaction) : null
}

/** The two ways out of `failed`, by what the search says of the payment. */
const RECOVERY_EVENTS = {
  succeeded: 'payment_found_after_refusal',
  processing: 'pending_payment_found_after_refusal',
} as const satisfies Partial<Record<TransactionStatus, TransactionEvent>>
export type RecoveredStatus = keyof typeof RECOVERY_EVENTS

/**
 * failed → succeeded, or → processing when the payment is still pending
 * (decisions of 30 Dec), the ONLY ways out of `failed`: a single-call attempt
 * that failed without a reference, whose payment an authenticated search proved (our id, amount, currency, vendor account). The
 * caller holds that proof. Status and reference are written together, only
 * while the attempt is still failed AND without a reference: an attempt failed
 * with its reference can never match. Back to processing, it is an ordinary
 * active attempt again (polling, webhook, expiry). Returns the attempt as this
 * write left it — never to be read again: a failed read must not hide a
 * payment — or null when this call wrote nothing.
 */
export async function recoverFailedAttempt(transactionId: string, externalId: string, status: RecoveredStatus): Promise<ReferencedTransaction | null> {
  const next = transitionTransaction(TransactionStatus.failed, RECOVERY_EVENTS[status])
  if (next instanceof Error) throw next
  const db = createServerClient()
  const { data, error } = await db
    .from('transactions')
    .update({ payment_status: next, external_id: externalId, failure_reason: null })
    .eq('id', transactionId)
    .eq('payment_status', TransactionStatus.failed)
    .eq('initiation_mode', 'single_call')
    .is('external_id', null)
    .select(ATTEMPT_COLUMNS)
  if (error) {
    if (error.code === '23505') return null // the reference is bound to another attempt
    throw error
  }
  return data.length > 0 ? (data[0] as ReferencedTransaction) : null
}

/**
 * Finds a transaction by its gateway reference.
 * Returns null if none exists (unknown reference → silent 200).
 */
export async function findTransactionByExternalId(
  externalId: string,
  gatewayCredentialId?: string,
): Promise<ReferencedTransaction | null> {
  const db = createServerClient()
  let query = db
    .from('transactions')
    .select('id, session_id, space_id, external_id, gateway_credential_id, payment_status, amount, currency')
    .eq('external_id', externalId)

  if (gatewayCredentialId !== undefined) {
    query = query.eq('gateway_credential_id', gatewayCredentialId)
  }

  const { data, error } = await query.maybeSingle()
  if (error) throw error
  return data as ReferencedTransaction | null
}

/** The session holds a recorded payment, whatever the session itself says (its own update may have failed). */
export async function hasSucceededAttempt(sessionId: string): Promise<boolean> {
  const db = createServerClient()
  const { data, error } = await db
    .from('transactions')
    .select('id')
    .eq('session_id', sessionId)
    .eq('payment_status', TransactionStatus.succeeded)
    .limit(1)
  if (error) throw error
  return data.length > 0
}

/** Ids of every successful attempt of a session, oldest first. */
export async function listSucceededAttempts(sessionId: string): Promise<{ id: string; external_id: string }[]> {
  const db = createServerClient()
  const { data, error } = await db
    .from('transactions')
    .select('id, external_id')
    .eq('session_id', sessionId)
    .eq('payment_status', 'succeeded')
    .order('created_at')
  if (error) throw error
  return data as { id: string; external_id: string }[] // never null on a success (0040)
}

const ACTIVE_STATUSES = ['pending', 'processing'] as const satisfies readonly TransactionStatus[]

/**
 * To call BEFORE a GET: writes the attempt, which changes its version for every
 * other instance, and returns it as it is now. Null when it is no longer in one
 * of these statuses. The polling schedule is not touched.
 */
export async function claimAttempt(id: string): Promise<ReferencedTransaction | null> {
  const db = createServerClient()
  const { data, error } = await db
    .from('transactions')
    .update({ updated_at: new Date().toISOString() }) // the trigger sets its own time
    .eq('id', id)
    .in('payment_status', [...ACTIVE_STATUSES, TransactionStatus.expired])
    .select(ATTEMPT_COLUMNS)
  if (error) throw error
  return data.length > 0 ? (data[0] as ReferencedTransaction) : null
}

/** Same as claimAttempt, for every active attempt of a session, oldest first. */
export async function claimActiveAttempts(sessionId: string): Promise<TransactionRow[]> {
  const db = createServerClient()
  const { data, error } = await db
    .from('transactions')
    .update({ updated_at: new Date().toISOString() })
    .eq('session_id', sessionId)
    .in('payment_status', [...ACTIVE_STATUSES])
    .select(ATTEMPT_COLUMNS)
  if (error) throw error
  return (data as TransactionRow[]).sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)))
}

/** Another request checked or wrote one of these attempts since the version given. */
export async function movedSince(attempts: TransactionRow[]): Promise<boolean> {
  if (attempts.length === 0) return false
  const db = createServerClient()
  const { data, error } = await db.from('transactions').select('id, updated_at').in('id', attempts.map((a) => a.id))
  if (error) throw error
  const now = new Map(data.map((row) => [row.id, row.updated_at]))
  return attempts.some((a) => now.get(a.id) !== a.updated_at)
}

const RECENT_FAILURE_MS = 30 * 60_000

/**
 * Single-call attempts that became failed WITHOUT a reference in the last 30
 * minutes (decision of 31 Dec): their payment may exist all the same, so the
 * gateway is asked again before any new request. The failure is the last write
 * of such a row, hence updated_at.
 */
export async function recentFailuresWithoutReference(sessionId: string): Promise<TransactionRow[]> {
  const db = createServerClient()
  const { data, error } = await db
    .from('transactions')
    .select(ATTEMPT_COLUMNS)
    .eq('session_id', sessionId)
    .eq('payment_status', TransactionStatus.failed)
    .eq('initiation_mode', 'single_call')
    .is('external_id', null)
    .gte('updated_at', new Date(Date.now() - RECENT_FAILURE_MS).toISOString())
    .order('created_at')
  if (error) throw error
  return data as TransactionRow[]
}

/** Makes the next polling run check this attempt, if it is still active. */
export async function checkAttemptNow(id: string): Promise<void> {
  const db = createServerClient()
  const { error } = await db
    .from('transactions')
    .update({ next_poll_at: new Date().toISOString() })
    .eq('id', id)
    .in('payment_status', [...ACTIVE_STATUSES])
  if (error) throw error
}

/** Younger than this, an attempt may still be waiting for the gateway's answer. */
const REQUEST_IN_FLIGHT_MS = 60_000

/**
 * Once an attempt succeeded (session reussie), the OTHER active attempts of the
 * session are never expired here (decision of 31 Dec, replaces the immediate
 * expiry of 21 Dec): their check is made due now, and the next polling run asks
 * the gateway about each one just before expiring it. No outbound call here.
 * An attempt still without a reference and very recent keeps its own schedule
 * (first check one minute after creation).
 */
export async function checkSiblingsNow(sessionId: string, succeededTransactionId: string): Promise<void> {
  const now = Date.now()
  const db = createServerClient()
  const siblings = () =>
    db
      .from('transactions')
      .update({ next_poll_at: new Date(now).toISOString() })
      .eq('session_id', sessionId)
      .neq('id', succeededTransactionId)
      .in('payment_status', [...ACTIVE_STATUSES])
  const results = await Promise.all([
    siblings().not('external_id', 'is', null),
    siblings().is('external_id', null).lte('created_at', new Date(now - REQUEST_IN_FLIGHT_MS).toISOString()),
  ])
  for (const { error } of results) if (error) throw error
}

/**
 * Validates that `event` is a legal transition from `expectedCurrentStatus`,
 * then performs a compare-and-swap write on payment_status.
 *
 * Self-contained: callers do not need to call transitionTransaction separately.
 * Returns the new status if the row was updated, null if another writer
 * already moved it (0 rows affected → the caller should re-read and retry).
 * Throws if the requested transition is not business-legal.
 *
 * A transition to `failed` must carry its failureReason, written in the same
 * UPDATE: the composite CHECK (payment_status = 'failed') = (failure_reason
 * is not null) rejects either column written alone. Any other target status
 * must not carry one. Both rules are enforced here, before touching the DB.
 *
 * `onlyWithoutReference` (decision of 29 Dec) adds `external_id IS NULL` to the
 * same UPDATE: an attempt whose reference was found meanwhile is not touched.
 *
 * `version` (decision of 31 Dec) does the same with the version read before the
 * GET: a decision never applies over a more recent check.
 */
export async function writeTransactionStatus(
  transactionId: string,
  expectedCurrentStatus: TransactionStatus,
  event: TransactionEvent,
  options: { failureReason?: FailureReason; onlyWithoutReference?: boolean; version?: string } = {},
): Promise<TransactionStatus | null> {
  // Its conditions are not checked here: recoverFailedAttempt only.
  if (expectedCurrentStatus === TransactionStatus.failed && (Object.values(RECOVERY_EVENTS) as TransactionEvent[]).includes(event)) throw new Error('writeTransactionStatus: use recoverFailedAttempt')
  const next = transitionTransaction(expectedCurrentStatus, event)
  if (next instanceof Error) throw next

  const { failureReason } = options
  if (next === 'failed' && !failureReason) {
    throw new Error(`writeTransactionStatus: transition to failed requires a failureReason (event ${event})`)
  }
  if (next !== 'failed' && failureReason) {
    throw new Error(`writeTransactionStatus: failureReason is only allowed on a transition to failed (got ${next})`)
  }

  const db = createServerClient()
  let query = db
    .from('transactions')
    .update(next === 'failed' ? { payment_status: next, failure_reason: failureReason } : { payment_status: next })
    .eq('id', transactionId)
    .eq('payment_status', expectedCurrentStatus)
  if (options.onlyWithoutReference) query = query.is('external_id', null)
  if (options.version) query = query.eq('updated_at', options.version)
  const { data, error } = await query.select('id')

  if (error) throw error
  return data && data.length > 0 ? next : null
}

/**
 * Atomically finds an existing transaction by gateway reference or creates it.
 *
 * Uses INSERT … ON CONFLICT DO NOTHING RETURNING * so that concurrent calls
 * with the same (gateway_credential_id, external_id) are safe: the DB decides
 * which writer wins and the losers fall back to a SELECT.  The old
 * find-then-insert pattern had a TOCTOU race that this eliminates.
 *
 * Conflict target depends on gateway_credential_id:
 *   - non-null → UNIQUE (gateway_credential_id, external_id)
 *   - null     → partial UNIQUE (external_id) WHERE gateway_credential_id IS NULL
 *
 * Called by openPayment() (checkout-payment.ts) once the gateway has answered
 * with its reference, to record the attempt exactly once.
 * NOT called by the webhook handler — webhooks only look up existing
 * transactions via findTransactionByExternalId(), they never create them.
 */
export async function upsertTransaction(payload: {
  /** Our transactions.id, when it was generated before calling the gateway. */
  id?: string
  /** Intent key of the "Pay" click that created this attempt (unique per session, 0030). */
  attempt_key?: string | null
  /** Strategy frozen on the attempt at creation (decision of 9 Dec). */
  capture_strategy?: CaptureStrategy | null
  /** Method the buyer chose (initiated); the gateway-reported one is stored apart. */
  payment_method_id?: string | null
  session_id: string
  space_id: string
  external_id: string
  gateway_credential_id: string | null
  amount: number
  currency: string
}): Promise<{ row: TransactionRow; created: boolean }> {
  // create_then_capture: the gateway is always called first, the row comes
  // after. Only insertSingleCallAttempt writes a row without a reference.
  if (!payload.external_id.trim()) {
    throw new Error('upsertTransaction: external_id is required (the gateway must be called before inserting)')
  }

  // Pick the right conflict target (see comment above).
  const onConflict = payload.gateway_credential_id !== null
    ? 'gateway_credential_id,external_id'
    : 'external_id'

  const db = createServerClient()
  const { data, error } = await db
    .from('transactions')
    .upsert(
      {
        ...(payload.id ? { id: payload.id } : {}),
        ...(payload.attempt_key ? { attempt_key: payload.attempt_key } : {}),
        ...(payload.capture_strategy ? { capture_strategy: payload.capture_strategy } : {}),
        ...(payload.payment_method_id ? { payment_method_id: payload.payment_method_id } : {}),
        session_id: payload.session_id,
        space_id: payload.space_id,
        external_id: payload.external_id,
        gateway_credential_id: payload.gateway_credential_id,
        amount: payload.amount,
        currency: payload.currency,
        payment_status: 'pending',
      },
      { onConflict, ignoreDuplicates: true },
    )
    .select('id, session_id, space_id, external_id, gateway_credential_id, payment_status, amount, currency')

  if (error) throw error

  // INSERT succeeded — new row returned.
  if (data && data.length > 0) {
    return { row: data[0] as TransactionRow, created: true }
  }

  // ON CONFLICT DO NOTHING — row already existed; fetch it.
  const existing = await findTransactionByExternalId(
    payload.external_id,
    payload.gateway_credential_id ?? undefined,
  )
  if (!existing) throw new Error(
    `upsertTransaction: conflict on (${payload.gateway_credential_id ?? 'null'}, ${payload.external_id}) but row not found`,
  )
  return { row: existing, created: false }
}
