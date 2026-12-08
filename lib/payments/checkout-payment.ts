import { randomUUID } from 'node:crypto'
import * as Sentry from '@sentry/nextjs'
import { createServerClient } from '@/lib/db/client'
import type { PaymentGateway } from './gateway'
import { loadGateway as loadRegisteredGateway } from './gateways'
import { upsertTransaction, type TransactionRow } from './idempotence'
import { SessionStatus, TransactionStatus } from './types'
import { validateAmount } from './validation'
import { applyGatewayStatus, verifyAndFetchStatus } from './verify-transaction'

export class SessionNotFoundError extends Error {
  name = 'SessionNotFoundError'
}

export class SessionClosedError extends Error {
  name = 'SessionClosedError'
}

/** The payment cannot be offered safely (configuration, unverifiable status). */
export class PaymentUnavailableError extends Error {
  name = 'PaymentUnavailableError'
}

/**
 * The gateway created the payment but our row could not be written. Carries
 * the two identifiers needed to reconcile by hand — never a token or a key.
 */
export class AttemptNotRecordedError extends Error {
  name = 'AttemptNotRecordedError'
  constructor(
    readonly transactionId: string,
    readonly externalId: string,
  ) {
    super(`Gateway transaction ${externalId} created for attempt ${transactionId} but not recorded`)
  }
}

// What the browser may receive. The widget is opened with the gateway
// transaction id ALONE: passed an amount, the FedaPay widget ignores the id
// and tries to create its own transaction (proven live, 8 Dec 2026).
export type OpenPaymentResult =
  | { kind: 'widget'; transactionId: string; publicKey: string }
  | { kind: 'already_paid' }

export interface CheckoutPaymentDeps {
  loadGateway: (credential: { id: string; gateway: string }) => Promise<PaymentGateway>
}

const defaultDeps: CheckoutPaymentDeps = { loadGateway: loadRegisteredGateway }

const ALREADY_PAID: OpenPaymentResult = { kind: 'already_paid' }

const ATTEMPT_COLUMNS = 'id, session_id, space_id, external_id, gateway_credential_id, payment_status, amount, currency'

type Db = ReturnType<typeof createServerClient>

// Same-instance double clicks share one run: without this, both requests
// would call the gateway before either row exists. Across instances the
// one-active-attempt index (migration 0029) is what holds.
const inflight = new Map<string, Promise<OpenPaymentResult>>()

/**
 * "Open the payment" for a checkout session: reopens the active attempt, or
 * creates a new one when there is none or the last one is definitively over.
 * The amount is never an input — it is read from our database.
 */
export function openPayment(sessionId: string, deps: Partial<CheckoutPaymentDeps> = {}): Promise<OpenPaymentResult> {
  const running = inflight.get(sessionId)
  if (running) return running
  const run = doOpenPayment(sessionId, { ...defaultDeps, ...deps }).finally(() => inflight.delete(sessionId))
  inflight.set(sessionId, run)
  return run
}

async function doOpenPayment(sessionId: string, deps: CheckoutPaymentDeps): Promise<OpenPaymentResult> {
  const db = createServerClient()
  const session = await loadSession(db, sessionId)

  if (session.status === SessionStatus.reussie) return ALREADY_PAID
  if (session.status !== SessionStatus.ouverte) throw new SessionClosedError(`Checkout session is ${session.status}`)

  const latest = await latestAttempt(db, sessionId)
  if (latest?.payment_status === TransactionStatus.succeeded) return ALREADY_PAID

  // Anything not definitively failed is checked against the gateway before
  // answering: a closed widget leaves its attempt pending and payable, so a
  // new attempt next to it could charge the buyer twice.
  if (latest && latest.payment_status !== TransactionStatus.failed) {
    const gateway = await gatewayFor(db, latest, deps)
    const status = await gateway.getTransactionStatus(latest.external_id)
    if (!status) throw new PaymentUnavailableError('The status of the current attempt could not be verified')

    await applyGatewayStatus(latest, status)
    if (status.status === 'succeeded') return ALREADY_PAID
    if (status.status === 'processing') return widget(gateway, latest.external_id)
    // failed (incl. expired at the gateway): a new attempt, new merchant_reference.
  }

  return createAttempt(db, session, deps)
}

async function createAttempt(db: Db, session: SessionRow, deps: CheckoutPaymentDeps): Promise<OpenPaymentResult> {
  const credential = await defaultCredential(db, session.space_id)
  const price = await loadPrice(db, session.payment_link_id)
  if (price.currency !== credential.currency) {
    throw new PaymentUnavailableError('The offer currency differs from the gateway currency (no conversion in V1)')
  }
  const customer = await loadCustomer(db, session.customer_id)
  const gateway = await deps.loadGateway(credential)
  if (!gateway.publicKey) throw new PaymentUnavailableError('The vendor gateway has no public key for the widget')

  // Our id exists before the gateway call and is sent as merchant_reference;
  // the row is written only once the gateway answered, so it always carries
  // both identifiers — never an empty external_id.
  const transactionId = randomUUID()

  let externalId: string
  try {
    const init = await gateway.initiatePayment({
      transactionId,
      money: { amount: price.amount, currency: price.currency },
      description: price.title,
      // Names are not stored on customers, and a phone number cannot be sent
      // without its country — only the e-mail is known for sure here.
      customer: { email: customer.email },
    })
    // init.paymentToken / paymentUrl are deliberately dropped here: the widget
    // path needs neither, and they must never be stored, logged or returned.
    externalId = init.externalId
  } catch (err) {
    // Includes a duplicate merchant_reference: surfaced, never retried with
    // the same reference, and no row is written.
    Sentry.captureException(err, { extra: { transactionId, sessionId: session.id } })
    throw err
  }

  try {
    await upsertTransaction({
      id: transactionId,
      session_id: session.id,
      space_id: session.space_id,
      external_id: externalId,
      gateway_credential_id: credential.id,
      amount: price.amount,
      currency: price.currency,
    })
  } catch (err) {
    if (isActiveAttemptConflict(err)) {
      // Another server instance won the race for this session: its attempt
      // is the one to show. Ours stays unused (pending) at the gateway.
      Sentry.captureMessage('Concurrent payment attempt lost the race; gateway transaction left unused', {
        level: 'warning',
        extra: { transactionId, externalId, sessionId: session.id },
      })
      const winner = await latestAttempt(db, session.id)
      if (winner && isActive(winner)) return widget(await gatewayFor(db, winner, deps), winner.external_id)
    }
    // Typically the session closed between the gateway call and the insert
    // (trigger 0018). Ids only: this is what a human needs to reconcile.
    Sentry.captureException(err, { extra: { transactionId, externalId, sessionId: session.id } })
    throw new AttemptNotRecordedError(transactionId, externalId)
  }

  return widget(gateway, externalId)
}

/**
 * The browser only says "the widget was closed". Nothing it could report
 * (onComplete transaction id or status) is read: the server re-checks the
 * attempt with one authenticated GET and decides alone. A closed widget never
 * abandons the session — it expires on its own deadline, and the attempt
 * stays payable meanwhile.
 */
export async function onWidgetClosed(sessionId: string, deps: Partial<CheckoutPaymentDeps> = {}): Promise<void> {
  const resolved = { ...defaultDeps, ...deps }
  const db = createServerClient()
  const latest = await latestAttempt(db, sessionId)
  if (!latest || !latest.gateway_credential_id) return
  if (latest.payment_status === TransactionStatus.succeeded || latest.payment_status === TransactionStatus.failed) return

  const gateway = await gatewayFor(db, latest, resolved)
  await verifyAndFetchStatus(latest.external_id, gateway)
}

function widget(gateway: PaymentGateway, externalId: string): OpenPaymentResult {
  if (!gateway.publicKey) throw new PaymentUnavailableError('The vendor gateway has no public key for the widget')
  return { kind: 'widget', transactionId: externalId, publicKey: gateway.publicKey }
}

function isActive(row: TransactionRow): boolean {
  return row.payment_status === TransactionStatus.pending || row.payment_status === TransactionStatus.processing
}

function isActiveAttemptConflict(err: unknown): boolean {
  const e = err as { code?: unknown; message?: unknown } | null
  return e?.code === '23505' && String(e.message).includes('transactions_one_active_per_session')
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

interface SessionRow {
  id: string
  status: SessionStatus
  space_id: string
  customer_id: string
  payment_link_id: string
}

async function loadSession(db: Db, sessionId: string): Promise<SessionRow> {
  const { data, error } = await db
    .from('checkout_sessions')
    .select('id, status, space_id, customer_id, payment_link_id')
    .eq('id', sessionId)
    .maybeSingle()
  if (error) throw error
  if (!data) throw new SessionNotFoundError('Checkout session not found')
  return { ...data, status: data.status as SessionStatus }
}

async function latestAttempt(db: Db, sessionId: string): Promise<TransactionRow | null> {
  const { data, error } = await db
    .from('transactions')
    .select(ATTEMPT_COLUMNS)
    .eq('session_id', sessionId)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle()
  if (error) throw error
  return data as TransactionRow | null
}

async function gatewayFor(db: Db, attempt: TransactionRow, deps: CheckoutPaymentDeps): Promise<PaymentGateway> {
  if (!attempt.gateway_credential_id) throw new PaymentUnavailableError('Attempt has no gateway credential')
  const { data, error } = await db
    .from('gateway_credentials')
    .select('id, gateway')
    .eq('id', attempt.gateway_credential_id)
    .single()
  if (error) throw error
  return deps.loadGateway(data)
}

async function defaultCredential(db: Db, spaceId: string): Promise<{ id: string; gateway: string; currency: string }> {
  const { data, error } = await db
    .from('gateway_credentials')
    .select('id, gateway, currency')
    .eq('space_id', spaceId)
    .eq('is_default', true)
    .eq('status', 'active')
    .maybeSingle()
  if (error) throw error
  if (!data) throw new PaymentUnavailableError('No active default gateway for this space')
  return data
}

async function loadPrice(db: Db, paymentLinkId: string): Promise<{ amount: number; currency: string; title: string }> {
  const { data, error } = await db
    .from('payment_links')
    .select('title, base_price_amount, offers!inner(base_price_amount, base_price_currency)')
    .eq('id', paymentLinkId)
    .single()
  if (error) throw error
  // The link may override the offer price; the currency is always the offer's.
  const amount = validateAmount(Number(data.base_price_amount ?? data.offers.base_price_amount))
  if (amount instanceof Error) throw new PaymentUnavailableError('The payment link has no valid price')
  return { amount, currency: data.offers.base_price_currency, title: data.title }
}

async function loadCustomer(db: Db, customerId: string): Promise<{ email: string }> {
  const { data, error } = await db.from('customers').select('email').eq('id', customerId).single()
  if (error) throw error
  return data
}
