import * as Sentry from '@sentry/nextjs'
import { after } from 'next/server'
import { createServerClient } from '@/lib/db/client'
import { safeError } from '@/lib/observability/safe-error'
import type { PaymentGateway } from './gateway'
import { loadGateway as loadRegisteredGateway } from './gateways'
import { verifyAndFetchStatus, type VerifyOutcome } from './verify-transaction'
import { emitPaymentEvent, logWebhookDecision } from './webhook-journal'
import { parseIncomingWebhook } from './webhook-schemas'

export interface WebhookDeps {
  loadGateway: (credential: { id: string; gateway: string }) => Promise<PaymentGateway>
  /** Runs `task` after the response, `delayMs` later. Default: Next's after(). */
  defer?: (task: () => Promise<void>, delayMs: number) => void
  /** Anti-rafale window per reference (default 5 s; shortened by tests only). */
  minIntervalMs?: number
}

/**
 * The verification outcome plus what the journal needs: the gateway id and the
 * event name. Decision of 22 Dec: a throttled webhook is never dropped —
 * `throttled_deferred` (one re-check scheduled at the end of the window) or
 * `throttled_coalesced` (a re-check is already scheduled for this reference).
 */
export type WebhookOutcome = (
  | Exclude<VerifyOutcome, { decision: 'throttled' }>
  | { decision: 'throttled_deferred' | 'throttled_coalesced'; transaction?: undefined; newStatus?: undefined; errorName?: undefined }
) & { externalId: string | null; eventName: string | null }

const DEFAULT_WINDOW_MS = 5_000
// Closes the window for sure before the re-check runs (timer precision).
const RECHECK_MARGIN_MS = 50
/** References with a re-check already scheduled on this instance (lock per reference). */
const scheduledRechecks = new Set<string>()

const defaultDefer = (task: () => Promise<void>, delayMs: number) => {
  after(() => new Promise<void>((resolve) => setTimeout(resolve, delayMs)).then(task))
}

/**
 * An incoming webhook is only a "you may verify" signal: no signature check
 * (abandoned on 20 Sept), and nothing from the payload is believed except
 * the reference. The status always comes from the vendor-authenticated GET,
 * through the same verifyAndFetchStatus as polling — with its S3 guards
 * (unknown or terminal reference → no outbound call, anti-rafale).
 */
export async function handleGatewayWebhook(
  gateway: string,
  rawBody: unknown,
  deps: WebhookDeps = { loadGateway: loadRegisteredGateway },
): Promise<WebhookOutcome> {
  const parsed = parseIncomingWebhook(gateway, rawBody)
  if (!parsed) return { decision: 'ignored_unknown', externalId: null, eventName: null }
  const ids = { externalId: parsed.externalId, eventName: parsed.eventName ?? null }

  // The reference must belong to an attempt made through THIS gateway;
  // otherwise it is unknown here and nothing is called.
  const credential = await credentialForReference(gateway, parsed.externalId)
  if (!credential) return { decision: 'ignored_unknown', ...ids }

  // Credentials are loaded (decrypted) only if verifyAndFetchStatus actually
  // needs an outbound call — never for a terminal or throttled reference.
  const provider = {
    getTransactionStatus: async (externalId: string) => (await deps.loadGateway(credential)).getTransactionStatus(externalId),
  }
  const windowMs = deps.minIntervalMs ?? DEFAULT_WINDOW_MS
  const outcome = await verifyAndFetchStatus(parsed.externalId, provider, windowMs)
  if (outcome.decision !== 'throttled') return { ...outcome, ...ids }

  // Decision of 22 Dec (option A): never dropped. ONE re-check at the end of
  // the window, through the usual path (unknown, terminal, CAS, late webhook
  // on an expired attempt) — still at most one GET per window and reference.
  const key = `${gateway}:${parsed.externalId}`
  if (scheduledRechecks.has(key)) return { decision: 'throttled_coalesced', ...ids }
  scheduledRechecks.add(key)
  ;(deps.defer ?? defaultDefer)(async () => {
    // Released first: a webhook arriving during this re-check schedules the next one.
    scheduledRechecks.delete(key)
    let result: VerifyOutcome
    try {
      result = await verifyAndFetchStatus(parsed.externalId, provider, windowMs)
    } catch (err) {
      Sentry.captureException(safeError(err), { extra: { externalId: parsed.externalId } })
      result = { decision: 'error', errorName: err instanceof Error ? err.name : 'UnknownError' }
    }
    const decision = result.decision === 'verified_unchanged' ? 'deferred_unchanged' : `deferred_${result.decision}`
    logWebhookDecision(gateway, { decision, ...ids, ...(result.errorName ? { errorName: result.errorName } : {}) })
    if (result.decision === 'status_written') await emitPaymentEvent(result)
  }, outcome.retryInMs + RECHECK_MARGIN_MS)
  return { decision: 'throttled_deferred', ...ids }
}

async function credentialForReference(gateway: string, externalId: string): Promise<{ id: string; gateway: string } | null> {
  const db = createServerClient()
  const { data, error } = await db
    .from('transactions')
    .select('gateway_credentials!inner(id, gateway)')
    .eq('external_id', externalId)
    .eq('gateway_credentials.gateway', gateway)
    .limit(1)
    .maybeSingle()
  if (error) throw error
  return data?.gateway_credentials ?? null
}
