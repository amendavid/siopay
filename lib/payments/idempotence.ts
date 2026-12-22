import { createServerClient } from '@/lib/db/client'
import { transitionTransaction, type TransactionEvent } from './transaction-state-machine'
import type { CaptureStrategy } from './capture-strategy'
import type { FailureReason, TransactionStatus } from './types'

export interface TransactionRow {
  id: string
  session_id: string
  space_id: string
  external_id: string
  gateway_credential_id: string | null
  payment_status: TransactionStatus
  amount: number
  currency: string
  /** Frozen at creation; reopen, polling and webhook read it, never the config. */
  capture_strategy?: string | null
  /** Normalised cause of a failed attempt (FailureReason), null otherwise. */
  failure_reason?: string | null
}

/**
 * Finds a transaction by its gateway reference.
 * Returns null if none exists (unknown reference → silent 200).
 */
export async function findTransactionByExternalId(
  externalId: string,
  gatewayCredentialId?: string,
): Promise<TransactionRow | null> {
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
  return data as TransactionRow | null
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
  return data
}

const ACTIVE_STATUSES = ['pending', 'processing'] as const satisfies readonly TransactionStatus[]

/**
 * Decision of 21 Dec: once an attempt succeeded (session reussie), the OTHER
 * active attempts of the session (pending / processing) are expired at once —
 * no outbound call. One compare-and-swap UPDATE on the active statuses
 * (.select + data.length, never count): an attempt that a concurrent writer
 * already resolved is left alone. Polling never re-checks an expired attempt;
 * only a late webhook can still resolve it (S3).
 */
export async function expireSiblingAttempts(
  sessionId: string,
  succeededTransactionId: string,
): Promise<{ id: string; external_id: string }[]> {
  // Both transitions are legal, checked by the state machine anyway.
  for (const status of ACTIVE_STATUSES) {
    const next = transitionTransaction(status, 'expire')
    if (next instanceof Error) throw next
  }
  const db = createServerClient()
  const { data, error } = await db
    .from('transactions')
    .update({ payment_status: 'expired' })
    .eq('session_id', sessionId)
    .neq('id', succeededTransactionId)
    .in('payment_status', [...ACTIVE_STATUSES])
    .select('id, external_id')
  if (error) throw error
  return data ?? []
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
 */
export async function writeTransactionStatus(
  transactionId: string,
  expectedCurrentStatus: TransactionStatus,
  event: TransactionEvent,
  options: { failureReason?: FailureReason } = {},
): Promise<TransactionStatus | null> {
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
  const { data, error } = await db
    .from('transactions')
    .update(next === 'failed' ? { payment_status: next, failure_reason: failureReason } : { payment_status: next })
    .eq('id', transactionId)
    .eq('payment_status', expectedCurrentStatus)
    .select('id')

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
  // A row without the gateway's reference could never be verified nor matched
  // by a webhook: the gateway is always called first, the row comes after.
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
