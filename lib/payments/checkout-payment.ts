import { randomUUID } from 'node:crypto'
import * as Sentry from '@sentry/nextjs'
import { safeError } from '@/lib/observability/safe-error'
import { createServerClient } from '@/lib/db/client'
import { classifyCaptureError, isKeyRefusal } from './capture-outcome'
import { loadGatewayStrategies, loadHostedPageDomain, resolveCaptureStrategies, resolveCaptureStrategy, type CaptureStrategy, type ResolvedCapture } from './capture-strategy'
import { gatewayWebhookUrl, paymentReturnUrl } from '@/lib/app-url'
import { normalizePhoneNumber, phoneForGateway, type CountryPhoneRules } from '@/lib/phone'
import { gatewayRefusalOf, testDiagnosticOf, type GatewayLinks, type PaymentGateway, type TestDiagnostic } from './gateway'
import { anomalyOf, logGatewayAnomaly } from './gateway-journal'
import { loadGateway as loadRegisteredGateway } from './gateways'
import {
  ATTEMPT_COLUMNS,
  claimActiveAttempts,
  claimAttempt,
  findTransactionById,
  hasSucceededAttempt,
  insertSingleCallAttempt,
  movedSince,
  recentFailuresWithoutReference,
  recordGatewayReference,
  upsertTransaction,
  writeTransactionStatus,
  type ReferencedTransaction,
  type TransactionRow,
} from './idempotence'
import { attachMissingReference } from './missing-reference'
import { acceptPaymentLinks, loadPaymentLinks, savePaymentLinks, type PaymentLinks } from './payment-links'
import { FailureReason, SessionStatus, TransactionStatus, type Money } from './types'
import { validateAmount } from './validation'
import { applyGatewayStatus, applyGatewayStatuses, SUCCESS_NOT_RECORDED, SuccessNotRecordedError, verifyAndFetchStatus, type GatewayStatus } from './verify-transaction'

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

/** This method, or the widget, cannot be offered by the vendor's gateway; refused before any gateway call. */
export class PaymentMethodUnavailableError extends Error {
  name = 'PaymentMethodUnavailableError'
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

/**
 * The gateway clearly refused the direct capture (4xx): the request was NOT
 * sent to the phone, so a new attempt can be offered at once. Never retried
 * automatically; the attempt stays pending and polling settles it — or is
 * already failed, for a single call the gateway confirms it does not hold.
 * `externalId` is null for a single call. Ids only.
 */
export class CaptureRejectedError extends Error {
  name = 'CaptureRejectedError'
  /** HTTP status and error code — TEST sessions only (decisions of 21 and 29 Dec), null otherwise. Not enumerable. */
  declare readonly testDiagnostic: TestDiagnostic | null
  constructor(
    readonly transactionId: string,
    readonly externalId: string | null,
    testDiagnostic: TestDiagnostic | null = null,
  ) {
    super(`Direct capture refused by the gateway for attempt ${transactionId} (gateway transaction ${externalId ?? 'none'})`)
    Object.defineProperty(this, 'testDiagnostic', { value: testDiagnostic, enumerable: false })
  }
}

/**
 * The gateway clearly refused to CREATE the payment (4xx): nothing exists at
 * the gateway, no row is written, a new attempt (new reference) can be offered
 * at once. The classified gateway error is kept as `cause`.
 */
export class InitiationRejectedError extends Error {
  name = 'InitiationRejectedError'
  /** HTTP status and error code — TEST sessions only (decisions of 21 and 29 Dec), null otherwise. Not enumerable. */
  declare readonly testDiagnostic: TestDiagnostic | null
  constructor(
    readonly transactionId: string,
    testDiagnostic: TestDiagnostic | null,
    options?: { cause?: unknown },
  ) {
    super(`Payment creation refused by the gateway for attempt ${transactionId}`, options)
    Object.defineProperty(this, 'testDiagnostic', { value: testDiagnostic, enumerable: false })
  }
}

/** Direct capture needs a valid phone number AND a country we know; refused before any gateway call. */
export class InvalidPhoneError extends Error {
  name = 'InvalidPhoneError'
}

const COUNTRY_CODE = /^[A-Za-z]{2}$/

/** What the buyer chose for a new attempt; no method means the gateway's widget, or its hosted page. */
export interface AttemptChoice {
  paymentMethodId?: string
  phone?: { number: string; country: string }
  /** Required by some gateways: passed on to them, never stored nor logged. */
  customerName?: string
}

// What the browser may receive. The widget is opened with the gateway
// transaction id ALONE: passed an amount, the FedaPay widget ignores the id
// and tries to create its own transaction (proven live, 8 Dec 2026). The
// environment is always live, fixed here by the server (decision of 21 Dec:
// SioPay never builds for a gateway test mode).
export const WIDGET_ENVIRONMENT = 'live'
export type WidgetResult = { kind: 'widget'; gatewayTransactionId: string; publicKey: string; environment: typeof WIDGET_ENVIRONMENT }
export type PaymentResult =
  | WidgetResult
  | { kind: 'awaiting_confirmation' }
  /** The buyer pays on a page or in an application: these links, checked, and nothing else. */
  | { kind: 'redirect'; links: PaymentLinks }
  | { kind: 'already_paid' }
  /**
   * An earlier payment may exist but cannot be settled right now (31 Dec):
   * nothing was sent, and the buyer must not be told to pay again.
   */
  | { kind: 'verification_in_progress' }
  /** failureReason: the NORMALISED cause of a failed attempt (decision of 22 Dec), never the gateway's text. */
  | { kind: 'new_attempt_required'; failureReason?: FailureReason }

export interface CheckoutPaymentDeps {
  loadGateway: (credential: { id: string; gateway: string }) => Promise<PaymentGateway>
  /**
   * Wait before searching a refused single call (decision of 24 Dec): live, a
   * payment was only found 2 s after the gateway's answer. Shortened by tests.
   */
  refusalSearchDelayMs: number
}

const defaultDeps: CheckoutPaymentDeps = { loadGateway: loadRegisteredGateway, refusalSearchDelayMs: 3_000 }

const ALREADY_PAID: PaymentResult = { kind: 'already_paid' }
const VERIFICATION_IN_PROGRESS: PaymentResult = { kind: 'verification_in_progress' }
const NEW_ATTEMPT_REQUIRED: PaymentResult = { kind: 'new_attempt_required' }
const KNOWN_FAILURE_REASONS: ReadonlySet<string> = new Set(Object.values(FailureReason))

/** "New attempt required", with the normalised cause when the attempt failed (decision of 22 Dec). */
function newAttemptRequired(failureReason: string | null | undefined): PaymentResult {
  return failureReason && KNOWN_FAILURE_REASONS.has(failureReason)
    ? { kind: 'new_attempt_required', failureReason: failureReason as FailureReason }
    : NEW_ATTEMPT_REQUIRED
}
const AWAITING_CONFIRMATION: PaymentResult = { kind: 'awaiting_confirmation' }

const ATTEMPT_KEY_INDEX = 'transactions_session_attempt_key_unique'

type Db = ReturnType<typeof createServerClient>

/**
 * REOPEN the latest attempt (page reload, widget reopened). Never creates an
 * attempt: reopening is not retrying.
 */
export async function reopenPayment(sessionId: string, deps: Partial<CheckoutPaymentDeps> = {}): Promise<PaymentResult> {
  const resolved = { ...defaultDeps, ...deps }
  const db = createServerClient()
  const session = await loadSession(db, sessionId)
  if (session.status === SessionStatus.reussie) return ALREADY_PAID
  assertPayable(session)

  // A recorded payment is enough, even if the session did not follow (30 Dec).
  const [latest, paid] = await Promise.all([latestAttempt(db, sessionId), hasSucceededAttempt(sessionId)])
  if (paid) return ALREADY_PAID
  if (!latest) return NEW_ATTEMPT_REQUIRED

  // Terminal on our side: no outbound call (S3 rule).
  if (latest.payment_status === TransactionStatus.succeeded) return ALREADY_PAID
  if (latest.payment_status === TransactionStatus.failed) return newAttemptRequired(latest.failure_reason)
  if (latest.payment_status === TransactionStatus.expired) return NEW_ATTEMPT_REQUIRED

  // A closed widget leaves its attempt pending and payable: the gateway
  // decides whether this same transaction can still be shown.
  const gateway = await gatewayFor(db, latest, resolved)
  let found: FoundAttempt | null
  try {
    found = await withReference(latest, gateway)
  } catch (err) {
    if (err instanceof SuccessNotRecordedError) return VERIFICATION_IN_PROGRESS
    throw err
  }
  // Nothing found (yet) for a single call: the phone may still ring.
  if (!found) return AWAITING_CONFIRMATION
  const settled = terminalAnswer(found.attempt)
  if (settled) return settled
  // Written before the GET (31 Dec): see claimAttempt.
  const attempt = (await claimAttempt(latest.id)) ?? found.attempt
  const status = found.proven ?? (await gateway.getTransactionStatus(attempt.external_id))
  if (!status) throw new PaymentUnavailableError('The status of the current attempt could not be verified')
  const applied = await applyGatewayStatus(attempt, status)
  if (applied.errorName === SUCCESS_NOT_RECORDED) return VERIFICATION_IN_PROGRESS

  if (status.status === 'succeeded') return ALREADY_PAID
  if (status.status === 'failed') return newAttemptRequired(status.failureReason)
  return stillPayable(gateway, attempt)
}

// Same-instance double send of one click shares one run: without this, both
// requests would call the gateway before either row exists. Across instances
// the (session_id, attempt_key) index (migration 0030) is what holds.
const inflight = new Map<string, Promise<PaymentResult>>()

/**
 * NEW ATTEMPT for one "Pay" click, identified by the browser's attempt_key
 * (reused as is if the same click is sent twice). Always possible while the
 * session is open and not past its deadline, even if an earlier attempt is
 * still pending: the buyer may switch method or number while a push waits.
 * Double payments are detected and reported, never prevented by refusing.
 */
export function startNewAttempt(
  sessionId: string,
  attemptKey: string,
  deps: Partial<CheckoutPaymentDeps> = {},
  choice: AttemptChoice = {},
): Promise<PaymentResult> {
  const flightKey = `${sessionId}:${attemptKey}`
  const running = inflight.get(flightKey)
  if (running) return running
  const run = doStartNewAttempt(sessionId, attemptKey, { ...defaultDeps, ...deps }, choice).finally(() => inflight.delete(flightKey))
  inflight.set(flightKey, run)
  return run
}

async function doStartNewAttempt(sessionId: string, attemptKey: string, deps: CheckoutPaymentDeps, choice: AttemptChoice): Promise<PaymentResult> {
  const db = createServerClient()
  const session = await loadSession(db, sessionId)
  if (session.status === SessionStatus.reussie) return ALREADY_PAID
  assertPayable(session)

  // Both reads depend on the session only (21 Dec: in parallel).
  const [sameClick, paid] = await Promise.all([attemptByKey(db, sessionId, attemptKey), hasSucceededAttempt(sessionId)])
  // A recorded payment is enough, even if the session did not follow (30 Dec).
  if (paid) return ALREADY_PAID
  // The same click already produced its attempt: answer with it, never a second one.
  if (sameClick) return resultFor(db, sameClick, deps)

  return createAttempt(db, session, attemptKey, deps, choice)
}

type Check =
  | { attempt: ReferencedTransaction; status: GatewayStatus | null }
  | { failed: 'unreachable' | 'no_reference' }
  /** Closed as failed meanwhile, already alerted. */
  | { failed: null }
  /** Paid, but the database refused it: already alerted. */
  | { failed: 'unrecorded' }

/**
 * Every earlier attempt that may hold a payment is asked about just before a new
 * request: if one turns out paid, the buyer must not be charged again. Null when
 * a new request may be sent.
 *
 * - ACTIVE attempts: a pending one does NOT block the new attempt, and neither
 *   does one we cannot verify (amount mismatch, unknown status, gateway
 *   unreachable): the buyer is never stuck — it is reported instead (8 Dec).
 * - Single calls FAILED without a reference in the last 30 minutes (31 Dec):
 *   searched by our id. If the search or the write fails, nothing is sent: the
 *   buyer is told that a verification is in progress.
 *
 * The GETs run in PARALLEL (21 Dec). EVERY outcome is applied before answering
 * (29 Dec): two attempts may both be paid, and both must be recorded.
 */
async function settlePreviousAttempts(db: Db, sessionId: string, deps: CheckoutPaymentDeps, isRepeat = false): Promise<PaymentResult | null> {
  // The active ones are written before their GET: see claimAttempt.
  const [active, failedRows] = await Promise.all([claimActiveAttempts(sessionId), recentFailuresWithoutReference(sessionId)])
  const recovered: ReferencedTransaction[] = []
  const onPaid = (tx: ReferencedTransaction) => void recovered.push(tx)

  const [checks, failures] = await Promise.all([
    Promise.all(
      active.map(async (row): Promise<Check> => {
        try {
          const gateway = await gatewayFor(db, row, deps)
          // The session follows below only, once every result is written.
          const found = await withReference(row, gateway, { syncSession: false, onPaid })
          if (!found) return { failed: 'no_reference' }
          const { attempt, proven } = found
          // Settled while its reference was searched: nothing left to ask.
          if (attempt.payment_status === TransactionStatus.failed) return { failed: null }
          if (attempt.payment_status === TransactionStatus.succeeded) return { attempt, status: { status: 'succeeded' } }
          return { attempt, status: proven ?? (await gateway.getTransactionStatus(attempt.external_id)) }
        } catch (err) {
          return { failed: err instanceof SuccessNotRecordedError ? 'unrecorded' : 'unreachable' }
        }
      }),
    ),
    Promise.all(failedRows.map((row) => recheckFailure(db, row, deps, onPaid))),
  ])

  const verified: Parameters<typeof applyGatewayStatuses>[0] = failures.flatMap((f) => (typeof f === 'object' ? [{ attempt: f.paid, status: { status: 'succeeded' as const } }] : []))
  const paid = verified.length > 0 || failures.includes('paid') || checks.some((check) => 'status' in check && check.status?.status === 'succeeded')
  // Someone else checked one of these attempts during our GETs: their answer
  // may be newer than our "pending" (31 Dec). Asked again, once — a page that
  // keeps checking must not block the buyer. A paid answer is always final.
  const seen = checks.map((check, i) => ('attempt' in check ? check.attempt : active[i]))
  if (!paid && !isRepeat && (await movedSince(seen))) {
    return settlePreviousAttempts(db, sessionId, deps, true)
  }

  for (const [i, row] of active.entries()) {
    const check = checks[i]
    if ('failed' in check) {
      if (check.failed === 'unreachable' || check.failed === 'no_reference') reportUnverifiablePreviousAttempt(row, check.failed)
    } else if (check.status) verified.push({ attempt: check.attempt, status: check.status })
    else reportUnverifiablePreviousAttempt(check.attempt, 'unverifiable')
  }
  try {
    await applyGatewayStatuses(verified, { recovered, unrecorded: checks.some((check) => 'failed' in check && check.failed === 'unrecorded') })
  } catch (err) {
    if (err instanceof SuccessNotRecordedError) return VERIFICATION_IN_PROGRESS
    throw err
  }
  if (paid) return ALREADY_PAID
  return failures.includes('unknown') ? VERIFICATION_IN_PROGRESS : null
}

/**
 * What the gateway now says of a single call failed without a reference:
 * 'unknown' forbids any new request; `{ paid }` is a payment proven by the
 * search, whose success is still to be written.
 */
async function recheckFailure(
  db: Db,
  row: TransactionRow,
  deps: CheckoutPaymentDeps,
  onPaid: (tx: ReferencedTransaction) => void,
): Promise<'paid' | 'clear' | 'unknown' | { paid: ReferencedTransaction }> {
  try {
    const search = await attachMissingReference(row, await gatewayFor(db, row, deps), { syncSession: false })
    if (search.outcome === 'none') return 'clear'
    // A payment carries our id but could not be matched: already alerted.
    if (search.outcome === 'mismatch') return 'unknown'
    if (search.recovered === 'succeeded') onPaid(search.row)
    if (search.row.payment_status === TransactionStatus.succeeded) return 'paid'
    if (search.status === 'succeeded') {
      // Paid, but another instance attached the reference first (31 Dec): the
      // search is the proof. Failed there, nothing can leave that status.
      return search.row.payment_status === TransactionStatus.failed ? 'unknown' : { paid: search.row }
    }
    // Pending or of unknown status: an ordinary active attempt again, which
    // never blocks a new one. Or a failure the gateway confirms.
    return 'clear'
  } catch (err) {
    const fields = { sessionId: row.session_id, transactionId: row.id }
    console.warn(JSON.stringify({ event: 'failed_attempt_not_rechecked', ...fields }))
    if (!(err instanceof SuccessNotRecordedError)) Sentry.captureException(safeError(err), { level: 'warning', extra: fields })
    return 'unknown'
  }
}

async function createAttempt(
  db: Db,
  session: SessionRow,
  attemptKey: string,
  deps: CheckoutPaymentDeps,
  choice: AttemptChoice,
): Promise<PaymentResult> {
  // Independent reads in parallel (21 Dec): one round trip each step.
  const [credential, price, customer] = await Promise.all([
    defaultCredential(db, session.space_id),
    loadPrice(db, session.payment_link_id),
    loadCustomer(db, session.customer_id),
  ])
  if (price.currency !== credential.currency) {
    throw new PaymentUnavailableError('The offer currency differs from the gateway currency (no conversion in V1)')
  }

  // Decided once, here — only the method the buyer clicked, re-resolved
  // server-side — then frozen on the attempt (capture_strategy).
  const [gateway, resolvedCapture, gatewayStrategies] = await Promise.all([
    deps.loadGateway(credential),
    choice.paymentMethodId
      ? resolveCaptureStrategy(credential.gateway, choice.paymentMethodId, session.space_id)
      : Promise.resolve<ResolvedCapture>({ strategy: 'widget', gatewayMethodCode: null }),
    loadGatewayStrategies(credential.gateway),
  ])
  // "Autre moyen de paiement" (31 Dec): the widget, or the hosted page of a
  // gateway that has one and no widget.
  const hostedPageDomain = !choice.paymentMethodId && !gatewayStrategies.has('widget') ? await loadHostedPageDomain(credential.gateway) : null
  const capture: ResolvedCapture = hostedPageDomain ? { strategy: 'redirect', gatewayMethodCode: null } : resolvedCapture
  // Refused here even if a browser asks for it: a disabled method with nothing
  // to fall back on, or the widget of a gateway that has none (24 Dec).
  const initiationMode = capture.strategy && gatewayStrategies.get(capture.strategy)
  if (!capture.strategy || !initiationMode) {
    throw new PaymentMethodUnavailableError('This payment method cannot be offered by the vendor gateway')
  }
  if (capture.strategy === 'redirect' && initiationMode === 'single_call') {
    throw new PaymentUnavailableError('Single-call redirection is not available yet')
  }
  if (capture.strategy === 'widget' && !gateway.publicKey) {
    throw new PaymentUnavailableError('The vendor gateway has no public key for the widget')
  }
  // Direct capture, or a method that redirects: phone AND country, checked here
  // before anything is created at the gateway. The country comes from the buyer
  // and must exist in our reference data — never deduced from a dialing prefix.
  // The number is normalized with the country's rules, then shaped for this
  // gateway just before the calls (decision of 21 Dec; every rule is data, 0038).
  const needsPhone = capture.strategy === 'direct' || (capture.strategy === 'redirect' && !hostedPageDomain)
  const prepared = needsPhone ? await validDirectPhone(db, choice.phone) : await optionalPhone(db, choice.phone)
  const phone = prepared ? await phoneForThisGateway(db, credential.gateway, prepared) : undefined
  const gatewayMethodCodes = hostedPageDomain
    ? await hostedPageMethods(credential.gateway, session.space_id, choice.phone?.country)
    : capture.gatewayMethodCode
      ? [capture.gatewayMethodCode]
      : []

  // Asked as late as possible, everything else being ready (31 Dec).
  const previous = await settlePreviousAttempts(db, session.id, deps)
  if (previous) return previous

  // Last check before any payment request (decision of 30 Dec): a payment
  // recorded meanwhile, whatever the session says. If this read fails, nothing
  // is sent.
  if (await hasSucceededAttempt(session.id)) return ALREADY_PAID

  if (initiationMode === 'single_call') {
    return payInOneCall(db, session, attemptKey, deps, choice, {
      credentialId: credential.id,
      money: { amount: price.amount, currency: price.currency },
      description: price.title,
      gateway,
      gatewayCode: credential.gateway,
      strategy: capture.strategy,
      gatewayMethodCode: capture.gatewayMethodCode,
      phone,
    })
  }

  // Our id exists before the gateway call and is sent as merchant_reference
  // (a new one per attempt); the row is written only once the gateway
  // answered, so it always carries both identifiers — never an empty external_id.
  const transactionId = randomUUID()
  // Which gateway and method a refusal comes from (28 Dec), in every report.
  const source = { gateway: credential.gateway, method: capture.gatewayMethodCode }

  let externalId: string
  let paymentToken: string | null
  let pageUrl: string | null
  try {
    const init = await gateway.initiatePayment({
      transactionId,
      money: { amount: price.amount, currency: price.currency },
      description: price.title,
      // Names are not stored on customers, and a phone number cannot be sent
      // without its country — only the e-mail is known for sure here.
      customer: { email: customer.email, ...(phone ? { phone } : {}), ...(choice.customerName ? { fullName: choice.customerName } : {}) },
      gatewayMethodCodes,
      onHostedPage: hostedPageDomain !== null,
      webhookUrl: gatewayWebhookUrl(credential.gateway),
      returnUrl: paymentReturnUrl(session.id),
    })
    // The token lives in this request only (capture below): never stored,
    // logged or returned. The page is read for a redirection only.
    externalId = init.externalId
    paymentToken = init.paymentToken
    pageUrl = capture.strategy === 'redirect' ? init.paymentUrl : null
  } catch (err) {
    // Includes a duplicate merchant_reference: surfaced, never retried with
    // the same reference, and no row is written.
    if (isKeyRefusal(err)) reportRefusedKeys(credential.gateway, credential.id)
    else Sentry.captureException(safeError(err), { extra: { ...source, transactionId, sessionId: session.id } })
    // A clear refusal (4xx, same rule as for the capture): nothing exists at
    // the gateway, the next attempt gets a new reference.
    const outcome = classifyCaptureError(err)
    logGatewayAnomaly(`request_${outcome === 'rejected' ? 'refused' : 'uncertain'}`, { ...source, ...anomalyOf(err), transactionId, externalId: null, sessionId: session.id })
    if (outcome === 'rejected') {
      throw new InitiationRejectedError(transactionId, session.is_test ? testDiagnosticOf(err) : null, { cause: err })
    }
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
      attempt_key: attemptKey,
      capture_strategy: capture.strategy,
      payment_method_id: choice.paymentMethodId ?? null,
    })
  } catch (err) {
    if (isSameClickConflict(err)) {
      // The same click won on another server instance: its attempt is the
      // answer. Ours stays unused (pending) at the gateway and expires there.
      Sentry.captureMessage('Same click created a second gateway transaction; left unused', {
        level: 'warning',
        extra: { transactionId, externalId, sessionId: session.id },
      })
      const winner = await attemptByKey(db, session.id, attemptKey)
      if (winner) return resultFor(db, winner, deps)
    }
    // Typically the session closed between the gateway call and the insert
    // (trigger 0018). Ids only: this is what a human needs to reconcile.
    Sentry.captureException(safeError(err), { extra: { transactionId, externalId, sessionId: session.id } })
    throw new AttemptNotRecordedError(transactionId, externalId)
  }

  let links: GatewayLinks | null = pageUrl === null ? null : { url: pageUrl }
  let captureFailed = false
  if (capture.strategy === 'direct' || (capture.strategy === 'redirect' && !links)) {
    // The row exists BEFORE the phone is asked, so webhook and polling can
    // always find the payment; a failed insert above never reaches here, so
    // no prompt is sent for an unrecorded attempt. One call, never retried:
    // a second one would ring the phone again.
    if (!paymentToken || !capture.gatewayMethodCode) {
      // Nothing can have been sent: same answer as a clear refusal.
      Sentry.captureMessage('Direct capture impossible: no token or gateway method identifier', {
        level: 'error',
        extra: { transactionId, externalId, sessionId: session.id },
      })
      throw new CaptureRejectedError(transactionId, externalId)
    }
    try {
      links =
        (await gateway.captureDirect({
          externalId,
          paymentToken,
          gatewayMethodCode: capture.gatewayMethodCode,
          phone,
          ...(choice.customerName ? { customer: { name: choice.customerName, email: customer.email } } : {}),
        })) ?? null
    } catch (err) {
      captureFailed = true
      // Told by the gateway in its own way (31 Dec): nothing was sent.
      if ((err as { keysRefused?: unknown } | null)?.keysRefused === true) await closeRefusedKeys(transactionId, credential)
      const outcome = classifyCaptureError(err)
      const extra = { ...source, transactionId, externalId, sessionId: session.id, outcome }
      logGatewayAnomaly(`request_${outcome === 'rejected' ? 'refused' : 'uncertain'}`, { ...source, ...anomalyOf(err), transactionId, externalId, sessionId: session.id })
      if (outcome === 'rejected') {
        Sentry.captureException(safeError(err), { extra })
        throw new CaptureRejectedError(transactionId, externalId, session.is_test ? testDiagnosticOf(err) : null)
      }
      // Uncertain: the prompt may be on the phone. Telling the buyer to check
      // it (rather than offering a new attempt) avoids a second prompt and a
      // double payment; polling settles this attempt.
      Sentry.captureException(safeError(err), { level: 'warning', extra })
    }
  }
  if (capture.strategy === 'direct') return AWAITING_CONFIRMATION
  if (capture.strategy === 'widget') return widget(gateway, externalId)

  // Redirection. Without a link the buyer has nothing to open, hence nothing to
  // wait for: told at once, like a refusal, and free to choose another method.
  // The attempt stays active, never captured again.
  const accepted = captureFailed
    ? null
    : await acceptPaymentLinks(links, { ...source, paymentMethodId: choice.paymentMethodId ?? null, hostedPageDomain, transactionId, externalId, sessionId: session.id })
  if (!accepted) throw new CaptureRejectedError(transactionId, externalId)
  await savePaymentLinks(transactionId, accepted)
  return { kind: 'redirect', links: accepted }
}

/** What the hosted page may show (31 Dec): the ACTIVE methods of the buyer's country, never a disabled one. */
async function hostedPageMethods(gatewayCode: string, spaceId: string, country: string | undefined): Promise<string[]> {
  if (!country || !COUNTRY_CODE.test(country)) throw new InvalidPhoneError('A country is required to list the payment methods')
  const methods = await resolveCaptureStrategies(gatewayCode, spaceId, { countryCode: country.toUpperCase() })
  const codes = methods.flatMap((m) => (m.strategy && m.gatewayMethodCode ? [m.gatewayMethodCode] : []))
  if (codes.length === 0) throw new PaymentMethodUnavailableError('No active payment method in this country')
  return codes
}

/** Keys refused at capture: the vendor is told and the attempt fails at once, as for a refused single call. Never hides the refusal itself. */
async function closeRefusedKeys(transactionId: string, credential: { id: string; gateway: string }): Promise<void> {
  reportRefusedKeys(credential.gateway, credential.id)
  try {
    await writeTransactionStatus(transactionId, TransactionStatus.pending, 'payment_failed', { failureReason: FailureReason.unknown })
  } catch (err) {
    Sentry.captureException(safeError(err), { extra: { transactionId } })
  }
}

/**
 * Single-call gateway (decisions of 24 Dec): ONE request creates the payment
 * and rings the phone. The row is written first — a double click is stopped
 * before any phone rings, and the payment stays traceable by our id even if
 * the answer is lost. The request is never sent again, whatever happens.
 */
async function payInOneCall(
  db: Db,
  session: SessionRow,
  attemptKey: string,
  deps: CheckoutPaymentDeps,
  choice: AttemptChoice,
  payment: {
    credentialId: string
    money: Money
    description: string
    gateway: PaymentGateway
    gatewayCode: string
    strategy: CaptureStrategy
    gatewayMethodCode: string | null
    phone: { number: string; country: string } | undefined
  },
): Promise<PaymentResult> {
  const { gateway, money, gatewayMethodCode, phone } = payment
  if (!gateway.singleCall || !gatewayMethodCode || !phone) {
    throw new PaymentUnavailableError('Single-call payment impossible: gateway, method identifier or phone missing')
  }

  const transactionId = randomUUID()
  let row: TransactionRow
  try {
    row = await insertSingleCallAttempt({
      id: transactionId,
      attempt_key: attemptKey,
      capture_strategy: payment.strategy,
      payment_method_id: choice.paymentMethodId ?? null,
      session_id: session.id,
      space_id: session.space_id,
      gateway_credential_id: payment.credentialId,
      amount: money.amount,
      currency: money.currency,
    })
  } catch (err) {
    // Nothing was sent. Same click on another instance: its attempt is the answer.
    const winner = isSameClickConflict(err) ? await attemptByKey(db, session.id, attemptKey) : null
    if (winner) return resultFor(db, winner, deps)
    throw err
  }

  let externalId: string
  try {
    ;({ externalId } = await gateway.singleCall.requestPayment({ transactionId, money, description: payment.description, gatewayMethodCode, phone }))
  } catch (err) {
    const outcome = classifyCaptureError(err)
    const source = { gateway: payment.gatewayCode, method: gatewayMethodCode }
    const extra = { ...source, transactionId, sessionId: session.id, outcome }
    logGatewayAnomaly(`request_${outcome === 'rejected' ? 'refused' : 'uncertain'}`, { ...source, ...anomalyOf(err), transactionId, externalId: null, sessionId: session.id })
    if (outcome === 'uncertain') {
      // The phone may be ringing: polling searches the payment by our id.
      Sentry.captureException(safeError(err), { level: 'warning', extra })
      return AWAITING_CONFIRMATION
    }
    if (isKeyRefusal(err)) reportRefusedKeys(payment.gatewayCode, payment.credentialId)
    else Sentry.captureException(safeError(err), { extra })
    const existing = await existsDespiteRefusal(row, gateway, err, deps.refusalSearchDelayMs)
    if (existing) return existing
    throw new CaptureRejectedError(transactionId, null, session.is_test ? testDiagnosticOf(err) : null)
  }

  // The phone is ringing: from here on, no failure may look like a refusal.
  // An unwritten reference is found again by polling.
  try {
    if (!(await recordGatewayReference(transactionId, externalId))) {
      Sentry.captureMessage('Gateway reference not recorded: the attempt or the reference is already bound', {
        level: 'error',
        extra: { transactionId, externalId, sessionId: session.id },
      })
    }
  } catch (err) {
    Sentry.captureException(safeError(err), { extra: { transactionId, externalId, sessionId: session.id } })
  }
  return AWAITING_CONFIRMATION
}

/**
 * The vendor must be told that the gateway refuses their keys (decision of
 * 29 Dec). The credential's id, never the key; one Sentry issue per credential.
 */
function reportRefusedKeys(gateway: string, gatewayCredentialId: string): void {
  Sentry.captureMessage('Vendor keys refused by the gateway', {
    level: 'error',
    fingerprint: ['vendor-keys-refused', gateway, gatewayCredentialId],
    extra: { gateway, gatewayCredentialId },
  })
}

/**
 * After a clear refusal (decision of 24 Dec): the gateway is searched by our
 * id a few seconds later. Nothing there → the attempt is failed, null. A payment
 * there → the answer for it. No clear answer → null too, but the attempt stays
 * pending and polling settles it.
 * Refused keys (decision of 29 Dec): failed at once, without any search.
 *
 * The failure is written only while the attempt is pending AND still without a
 * reference, in one UPDATE (decision of 29 Dec): another request may have found
 * the payment since our own search.
 */
async function existsDespiteRefusal(row: TransactionRow, gateway: PaymentGateway, refused: unknown, delayMs: number): Promise<PaymentResult | null> {
  try {
    // Refused by our own checks (nothing left this server) or for its keys
    // (nothing was created): nothing to search.
    const keysRefused = isKeyRefusal(refused)
    const neverSent = (refused as { notSent?: unknown } | null)?.notSent === true
    if (!neverSent && !keysRefused) {
      await new Promise((resolve) => setTimeout(resolve, delayMs))
      const search = await attachMissingReference(row, gateway)
      if (search.outcome === 'attached') return terminalAnswer(search.row) ?? AWAITING_CONFIRMATION
      if (search.outcome === 'mismatch') return null
    }
    // Refused keys are not the buyer's fault: `unknown`, whatever the code.
    const code = keysRefused ? null : gatewayRefusalOf(refused)?.code
    const failureReason = code ? gateway.normalizeFailureReason(code) : FailureReason.unknown
    const failed = await writeTransactionStatus(row.id, TransactionStatus.pending, 'payment_failed', { failureReason, onlyWithoutReference: true })
    if (!failed) return await answerAfterConflict(row.id, gateway)
  } catch (err) {
    // Found paid, but not written (already alerted): polling settles it.
    if (err instanceof SuccessNotRecordedError) return VERIFICATION_IN_PROGRESS
    Sentry.captureException(safeError(err), { level: 'warning', extra: { transactionId: row.id, sessionId: row.session_id } })
  }
  return null
}

/** Another request moved the attempt first: read it again and, if it now has a reference, let the gateway decide. */
async function answerAfterConflict(transactionId: string, gateway: PaymentGateway): Promise<PaymentResult | null> {
  const current = await findTransactionById(transactionId)
  const settled = terminalAnswer(current)
  if (settled) return settled
  if (current.external_id === null) return null

  const attempt = { ...current, external_id: current.external_id }
  try {
    const status = await gateway.getTransactionStatus(attempt.external_id)
    if (status) {
      const { errorName } = await applyGatewayStatus(attempt, status)
      if (errorName === SUCCESS_NOT_RECORDED) return VERIFICATION_IN_PROGRESS
      if (status.status === 'succeeded') return ALREADY_PAID
      if (status.status === 'failed') return newAttemptRequired(status.failureReason)
    }
  } catch (err) {
    Sentry.captureException(safeError(err), { level: 'warning', extra: { transactionId, externalId: attempt.external_id } })
  }
  // The payment exists: the phone may be ringing, polling settles it.
  return AWAITING_CONFIRMATION
}

/** The answer for an attempt that is final on our side; null when the gateway must still be asked. */
function terminalAnswer(row: TransactionRow): PaymentResult | null {
  if (row.payment_status === TransactionStatus.succeeded) return ALREADY_PAID
  if (row.payment_status === TransactionStatus.failed) return newAttemptRequired(row.failure_reason)
  return null
}

/** `proven`: the search itself said paid, which no other GET may contradict (31 Dec). */
interface FoundAttempt {
  attempt: ReferencedTransaction
  proven: GatewayStatus | null
}

/** The attempt with its reference, searched at the gateway if it is missing; null when no matching payment is found. */
async function withReference(
  row: TransactionRow,
  gateway: PaymentGateway,
  options: { syncSession?: boolean; onPaid?: (tx: ReferencedTransaction) => void } = {},
): Promise<FoundAttempt | null> {
  if (row.external_id !== null) return { attempt: { ...row, external_id: row.external_id }, proven: null }
  const search = await attachMissingReference(row, gateway, options)
  if (search.outcome !== 'attached') return null
  if (search.recovered === 'succeeded') options.onPaid?.(search.row)
  return { attempt: search.row, proven: search.status === 'succeeded' ? { status: 'succeeded' } : null }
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
  if (!latest || !latest.gateway_credential_id || latest.external_id === null) return
  if (latest.payment_status === TransactionStatus.succeeded || latest.payment_status === TransactionStatus.failed) return

  const gateway = await gatewayFor(db, latest, resolved)
  await verifyAndFetchStatus(latest.external_id, gateway)
}

/**
 * An earlier attempt could not be checked before a new one was created: if it
 * is paid later, the double-payment report will follow. Ids and a reason
 * only — never the error text or a gateway payload.
 */
function reportUnverifiablePreviousAttempt(row: TransactionRow, reason: 'unverifiable' | 'unreachable' | 'no_reference'): void {
  const fields = { reason, sessionId: row.session_id, transactionId: row.id, externalId: row.external_id }
  console.warn(JSON.stringify({ event: 'unverifiable_previous_attempt', ...fields }))
  Sentry.captureMessage('Previous attempt could not be verified before a new attempt', { level: 'warning', extra: fields })
}

/** Answer for an attempt that already exists for this click (no GET: the click is the same). */
async function resultFor(db: Db, row: TransactionRow, deps: CheckoutPaymentDeps): Promise<PaymentResult> {
  if (row.payment_status === TransactionStatus.succeeded) return ALREADY_PAID
  if (row.payment_status === TransactionStatus.failed) return newAttemptRequired(row.failure_reason)
  if (row.payment_status === TransactionStatus.expired) return NEW_ATTEMPT_REQUIRED
  if (row.capture_strategy === 'widget' || !row.capture_strategy) return widget(await gatewayFor(db, row, deps), row.external_id)
  return withoutWidget(row)
}

/** Direct: confirmed on the phone. Redirection: the SAME links again, never a new request (31 Dec). */
async function withoutWidget(row: TransactionRow): Promise<PaymentResult> {
  const links = row.capture_strategy === 'redirect' ? await loadPaymentLinks(row.id) : null
  return links ? { kind: 'redirect', links } : AWAITING_CONFIRMATION
}

/**
 * A still-payable attempt, answered by its FROZEN strategy — never by the
 * configuration of the moment. A direct attempt is never captured again.
 */
async function stillPayable(gateway: PaymentGateway, row: TransactionRow): Promise<PaymentResult> {
  return row.capture_strategy === 'widget' || !row.capture_strategy ? widget(gateway, row.external_id) : withoutWidget(row)
}

function widget(gateway: PaymentGateway, externalId: string | null): WidgetResult {
  if (externalId === null) throw new PaymentUnavailableError('The attempt has no gateway transaction to open')
  if (!gateway.publicKey) throw new PaymentUnavailableError('The vendor gateway has no public key for the widget')
  return { kind: 'widget', gatewayTransactionId: externalId, publicKey: gateway.publicKey, environment: WIDGET_ENVIRONMENT }
}

function isSameClickConflict(err: unknown): boolean {
  const e = err as { code?: unknown; message?: unknown } | null
  return e?.code === '23505' && String(e.message).includes(ATTEMPT_KEY_INDEX)
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

interface SessionRow {
  id: string
  status: SessionStatus
  expires_at: string
  space_id: string
  customer_id: string
  payment_link_id: string
  is_test: boolean
}

function assertPayable(session: SessionRow): void {
  if (session.status !== SessionStatus.ouverte) throw new SessionClosedError(`Checkout session is ${session.status}`)
  if (new Date(session.expires_at).getTime() <= Date.now()) throw new SessionClosedError('Checkout session is past its deadline')
}

async function loadSession(db: Db, sessionId: string): Promise<SessionRow> {
  const { data, error } = await db
    .from('checkout_sessions')
    .select('id, status, expires_at, space_id, customer_id, payment_link_id, is_test')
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

async function attemptByKey(db: Db, sessionId: string, attemptKey: string): Promise<TransactionRow | null> {
  const { data, error } = await db
    .from('transactions')
    .select(ATTEMPT_COLUMNS)
    .eq('session_id', sessionId)
    .eq('attempt_key', attemptKey)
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

interface PreparedPhone {
  number: string
  country: string
  rules: CountryPhoneRules
}

async function validDirectPhone(db: Db, phone: AttemptChoice['phone']): Promise<PreparedPhone> {
  if (!phone) throw new InvalidPhoneError('A phone number and its country are required for a direct capture')
  if (!COUNTRY_CODE.test(phone.country)) throw new InvalidPhoneError('Malformed country code')
  const country = phone.country.toUpperCase()
  const { data, error } = await db
    .from('countries')
    .select('code, phone_dial_code, phone_number_length, phone_legacy_number_length, phone_legacy_prefix')
    .eq('code', country)
    .maybeSingle()
  if (error) throw error
  if (!data) throw new InvalidPhoneError('Country not supported')
  const rules: CountryPhoneRules = {
    dialCode: data.phone_dial_code,
    numberLength: data.phone_number_length,
    legacyNumberLength: data.phone_legacy_number_length,
    legacyPrefix: data.phone_legacy_prefix,
  }
  const normalized = normalizePhoneNumber(phone.number, rules)
  if (!normalized.ok) throw new InvalidPhoneError('Malformed phone number')
  return { number: normalized.number, country, rules }
}

/** Widget: the phone only prefills the gateway form — dropped, never blocking, when it does not fit. */
async function optionalPhone(db: Db, phone: AttemptChoice['phone']): Promise<PreparedPhone | undefined> {
  if (!phone) return undefined
  try {
    return await validDirectPhone(db, phone)
  } catch (err) {
    if (err instanceof InvalidPhoneError) return undefined
    throw err
  }
}

/** The number as this gateway accepts it in direct collection (gateways.direct_phone_*). */
async function phoneForThisGateway(db: Db, gatewayCode: string, phone: PreparedPhone): Promise<{ number: string; country: string }> {
  const { data, error } = await db
    .from('gateways')
    .select('direct_phone_keeps_national_prefix, direct_phone_includes_dial_code')
    .eq('code', gatewayCode)
    .single()
  if (error) throw error
  // Sent without its dialing code, the request would be accepted, then fail.
  if (data.direct_phone_includes_dial_code && phone.rules.dialCode === null) {
    throw new InvalidPhoneError('No dialing code known for this country')
  }
  const number = phoneForGateway(phone.number, phone.rules, {
    keepsNationalPrefix: data.direct_phone_keeps_national_prefix,
    includesDialCode: data.direct_phone_includes_dial_code,
  })
  return { number, country: phone.country }
}

async function loadCustomer(db: Db, customerId: string): Promise<{ email: string }> {
  const { data, error } = await db.from('customers').select('email').eq('id', customerId).single()
  if (error) throw error
  return data
}
