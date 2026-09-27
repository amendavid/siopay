import * as Sentry from '@sentry/nextjs'
import { createServerClient } from '@/lib/db/client'
import { transitionSession, type SessionEvent } from './session-state-machine'
import { SessionStatus } from './types'

/**
 * Picks the session event for a successful payment, based on the CURRENT
 * session status: an open session succeeds normally, an expired/abandoned one
 * is reopened by a late payment (S3). Returns null when already reussie.
 */
function successEventFor(current: SessionStatus): SessionEvent | null {
  switch (current) {
    case SessionStatus.ouverte:
      return 'payment_succeeded'
    case SessionStatus.expiree:
    case SessionStatus.abandonnee:
      return 'late_payment_succeeded'
    case SessionStatus.reussie:
      return null
  }
}

async function readSessionStatus(sessionId: string): Promise<SessionStatus> {
  const db = createServerClient()
  const { data, error } = await db.from('checkout_sessions').select('status').eq('id', sessionId).single()
  if (error) throw error
  return data.status as SessionStatus
}

/**
 * Moves a checkout session to `reussie` after one of its transactions
 * succeeded. Compare-and-swap on status, one retry on concurrent conflict —
 * same pattern as writeTransactionStatus (select('id') + data.length, never
 * count: PostgREST returns null counts on mutations).
 *
 * Only called on success: a failed attempt never moves the session, it stays
 * `ouverte` so the buyer can retry within the same session.
 */
export async function markSessionSucceeded(sessionId: string, transactionId: string): Promise<SessionStatus> {
  const db = createServerClient()

  for (let attempt = 0; attempt < 2; attempt++) {
    const current = await readSessionStatus(sessionId)
    const event = successEventFor(current)

    if (!event) {
      // A second successful attempt on an already-successful session means
      // the buyer was charged twice — never silent.
      Sentry.captureMessage('Successful transaction on an already reussie checkout session', {
        level: 'warning',
        extra: { sessionId, transactionId },
      })
      return current
    }

    const next = transitionSession(current, event)
    if (next instanceof Error) throw next

    const { data, error } = await db
      .from('checkout_sessions')
      .update({ status: next })
      .eq('id', sessionId)
      .eq('status', current)
      .select('id')

    if (error) throw error
    if (data && data.length > 0) return next
    // CAS missed: another writer moved the session — re-read and retry once.
  }

  throw new Error(`markSessionSucceeded: session ${sessionId} kept changing concurrently`)
}
