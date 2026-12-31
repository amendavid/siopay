/**
 * Single-call payments (decisions of 24 and 28 Dec) through the REAL core and
 * the REAL FeexPay adapter: only the network and the database are simulated
 * (test/fake-db.ts). The database guarantees themselves are covered by
 * single-call.integration.test.ts, on a preview branch.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createFakeDb } from '@/test/fake-db'

vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }))
import * as Sentry from '@sentry/nextjs'

const h = vi.hoisted(() => ({ db: null as unknown as { from: (t: string) => unknown } }))
vi.mock('@/lib/db/client', () => ({ createServerClient: () => h.db }))

import { CaptureRejectedError, PaymentMethodUnavailableError, reopenPayment, startNewAttempt } from '../checkout-payment'
import { paymentErrorResponse, paymentResponse } from '../checkout-response'
import { errorCode } from '../gateway'
import { withReadJournal } from '../gateways'
import { createFedaPayGateway } from '../gateways/fedapay'
import { createFeexPayGateway } from '../gateways/feexpay'
import { API_KEY, KEY_BLOCKED, NOT_FOUND, payment, SHOP } from '../gateways/feexpay/__tests__/fixtures'
import { pollAttempt, pollDueAttempts } from '../polling'

const MTN = 'method-mtn'
const DISABLED = 'method-disabled'
const PHONE = { number: '0199887766', country: 'BJ' }
const choice = { paymentMethodId: MTN, phone: PHONE }
const PERSONAL = ['0199887766', '99887766', 'buyer@example.test', API_KEY, SHOP]

// --- FeexPay, simulated ----------------------------------------------------
type Remote = Record<string, unknown> & { reference: string; callback_info: string; status: string }
let remote: Remote[]
let posts: { url: string; body: Record<string, unknown> }[]
let onPost: (body: Record<string, unknown>) => Response | Promise<Response>
let onGet: (() => Response) | null
let refSeq = 0
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status })

function create(body: Record<string, unknown>, over: Record<string, unknown> = {}): Remote {
  const made = payment({ reference: `ref-${++refSeq}`, callback_info: body.callback_info, amount: body.amount, ...over }) as Remote
  remote.push(made)
  return made
}

const feexpay = vi.fn<typeof fetch>(async (input, init) => {
  const url = new URL(String(input))
  if (init?.method === 'POST') {
    const body = JSON.parse(String(init.body))
    posts.push({ url: url.pathname, body })
    return onPost(body)
  }
  if (onGet) return onGet()
  const id = decodeURIComponent(url.pathname.split('/').pop()!)
  const found = remote.find((p) => (url.searchParams.get('by') === 'callback_info' ? p.callback_info : p.reference) === id)
  return found ? json(200, found) : json(404, NOT_FOUND)
})

const deps = {
  refusalSearchDelayMs: 0,
  loadGateway: async (credential: { id: string; gateway: string }) =>
    withReadJournal(createFeexPayGateway({ credentialId: credential.id, credentials: { api_key: API_KEY, shop_id: SHOP }, fetch: feexpay }), credential),
}

// --- our data --------------------------------------------------------------
let fake: ReturnType<typeof createFakeDb>
const method = (id: string, code: string, enabled: boolean) => ({
  gateway_code: 'feexpay',
  payment_method_id: id,
  gateway_method_code: code,
  payment_methods: { name: code, country_code: 'BJ' },
  gateway_method_strategies: [
    { strategy: 'direct', gateway_method_policies: [{ strategy: 'direct', is_enabled: enabled, allow_vendor_preference: false }], space_gateway_method_preferences: [] },
  ],
})

let consoleSpies: ReturnType<typeof vi.spyOn>[]
let httpBodies: string[]
beforeEach(() => {
  vi.clearAllMocks()
  remote = []
  posts = []
  httpBodies = []
  onGet = null
  onPost = (body) => {
    const made = create(body)
    return json(202, { reference: made.reference, message: 'Accepted', status: 'PENDING', amount: body.amount, callback_info: body.callback_info, phoneNumber: body.phoneNumber })
  }
  fake = createFakeDb({
    checkout_sessions: [
      { id: 'sess', status: 'ouverte', expires_at: new Date(Date.now() + 3_600_000).toISOString(), space_id: 'space', customer_id: 'cust', payment_link_id: 'link', is_test: false },
    ],
    gateway_credentials: [{ id: 'cred', gateway: 'feexpay', space_id: 'space', currency: 'XOF', is_default: true, status: 'active' }],
    payment_links: [{ id: 'link', title: 'Formation', base_price_amount: 100, offers: { base_price_amount: 100, base_price_currency: 'XOF' } }],
    customers: [{ id: 'cust', email: 'buyer@example.test' }],
    gateways: [{ code: 'feexpay', direct_phone_keeps_national_prefix: true, direct_phone_includes_dial_code: true }],
    gateway_strategies: [{ gateway_code: 'feexpay', strategy: 'direct', initiation_mode: 'single_call' }],
    gateway_methods: [method(MTN, 'mtn', true), method(DISABLED, 'moov', false)],
    countries: [{ code: 'BJ', phone_dial_code: '229', phone_number_length: 10, phone_legacy_number_length: 8, phone_legacy_prefix: '01' }],
    transactions: [],
  })
  h.db = fake
  consoleSpies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((s) => vi.spyOn(console, s).mockImplementation(() => {}))
})

const emitted = () =>
  JSON.stringify([
    consoleSpies.map((s) => s.mock.calls),
    vi.mocked(Sentry.captureMessage).mock.calls,
    vi.mocked(Sentry.captureException).mock.calls.map(([e, c]) => [String(e), c]),
  ])

afterEach(() => {
  // Whatever the scenario: no personal data nor secret in any output, and our
  // transaction ids never in an answer to the browser.
  for (const value of PERSONAL) expect(emitted() + httpBodies.join()).not.toContain(value)
  for (const tx of rows()) expect(httpBodies.join()).not.toContain(tx.id)
  consoleSpies.forEach((s) => s.mockRestore())
})

type Tx = { id: string; external_id: string | null; payment_status: string; initiation_mode: string; failure_reason: string | null; poll_count: number; next_poll_at: string; created_at: string }
const rows = () => fake.tables.transactions as unknown as Tx[]
const session = () => fake.tables.checkout_sessions[0]
const journal = () =>
  consoleSpies
    .flatMap((s) => s.mock.calls)
    .map(([line]) => JSON.parse(String(line)) as Record<string, unknown>)
const anomalies = () => journal().filter((l) => l.event === 'gateway_anomaly')
const alerts = () => vi.mocked(Sentry.captureMessage).mock.calls.map(([m]) => m)

let click = 0
/** One click, answered over HTTP like the route does. */
async function pay(key = `click-${++click}`, over: Record<string, unknown> = choice) {
  const res = await startNewAttempt('sess', key, deps, over).then(paymentResponse, (err: unknown) => {
    if (!(err instanceof CaptureRejectedError || err instanceof PaymentMethodUnavailableError)) throw err
    return paymentErrorResponse(err)
  })
  const text = await res.text()
  httpBodies.push(text)
  return { status: res.status, body: JSON.parse(text) }
}
const poll = (tx: Tx) => pollAttempt({ ...tx, credential: { id: 'cred', gateway: 'feexpay' } }, deps)

// ---------------------------------------------------------------------------
describe('single call — the request', () => {
  it('the row exists BEFORE the call, without a reference; then the reference is written', async () => {
    let atCall: Tx[] = []
    const answer = onPost
    onPost = (body) => {
      atCall = rows().map((r) => ({ ...r }))
      return answer(body)
    }
    expect(await pay()).toEqual({ status: 200, body: { awaitingConfirmation: true } })

    expect(atCall).toHaveLength(1)
    expect(atCall[0]).toMatchObject({ external_id: null, initiation_mode: 'single_call', payment_status: 'pending' })
    expect(rows()[0]).toMatchObject({ external_id: remote[0].reference, payment_status: 'pending' })
    // Amount from our database, number with its dialing code, our id sent along.
    expect(posts).toEqual([{ url: '/api/transactions/public/requesttopay/mtn', body: { shop: SHOP, amount: 100, phoneNumber: '2290199887766', description: 'Formation', callback_info: rows()[0].id } }])
  })

  it('the same click on two instances → ONE phone rings', async () => {
    const { insertSingleCallAttempt } = await import('../idempotence')
    // The other instance already wrote its row for this click.
    await insertSingleCallAttempt({ id: 'other', attempt_key: 'same', capture_strategy: 'direct', payment_method_id: MTN, session_id: 'sess', space_id: 'space', gateway_credential_id: 'cred', amount: 100, currency: 'XOF' })
    expect((await pay('same')).body).toEqual({ awaitingConfirmation: true })
    expect(posts).toHaveLength(0)
    expect(rows()).toHaveLength(1)
  })

  it('the row cannot be written → nothing is sent', async () => {
    fake.failOnce('transactions', 'insert')
    await expect(pay()).rejects.toMatchObject({ code: '57P01' })
    expect(posts).toHaveLength(0)
  })

  it('answer lost (timeout) → "check your phone", never resent; polling finds the payment and settles it', async () => {
    onPost = (body) => {
      create(body)
      throw new DOMException('timed out', 'TimeoutError')
    }
    expect((await pay()).body).toEqual({ awaitingConfirmation: true })
    expect(rows()[0]).toMatchObject({ external_id: null, payment_status: 'pending' })
    expect(anomalies()).toEqual([expect.objectContaining({ anomaly: 'request_uncertain', gateway: 'feexpay', method: 'mtn', httpStatus: null })])

    remote[0].status = 'SUCCESSFUL'
    expect(await poll(rows()[0])).toBe('resolved')
    expect(rows()[0]).toMatchObject({ external_id: remote[0].reference, payment_status: 'succeeded' })
    expect(session().status).toBe('reussie')
    expect(posts).toHaveLength(1)
  })

  it('reference received but not written (database outage) → still "check your phone", found again by polling', async () => {
    fake.failWhile((table, op, values) => table === 'transactions' && op === 'update' && 'external_id' in (values ?? {}))
    expect((await pay()).body).toEqual({ awaitingConfirmation: true })
    fake.failWhile(null)
    expect(rows()[0].external_id).toBeNull()
    await poll(rows()[0])
    expect(rows()[0].external_id).toBe(remote[0].reference)
  })
})

describe('single call — clear refusal, then a search by our id', () => {
  const refuse = (status: number, body: unknown) => () => json(status, body)

  it('nothing exists at the gateway → failed with its cause, a new attempt is possible at once', async () => {
    onPost = refuse(400, { statusCode: 400, code: 'PAYER_NOT_FOUND', message: 'numéro 2290199887766 inconnu' })
    expect(await pay()).toEqual({ status: 422, body: { error: 'capture_rejected' } })
    expect(rows()[0]).toMatchObject({ payment_status: 'failed', failure_reason: 'invalid_number', external_id: null })
    expect(anomalies()).toEqual([
      expect.objectContaining({ anomaly: 'request_refused', gateway: 'feexpay', method: 'mtn', httpStatus: 400, gatewayErrorCode: 'PAYER_NOT_FOUND' }),
    ])
    expect(session().status).toBe('ouverte')
  })

  it('a payment exists despite the refusal → attached, pending, "check your phone"', async () => {
    onPost = (body) => {
      create(body)
      return json(409, { statusCode: 409, message: 'conflict' })
    }
    expect((await pay()).body).toEqual({ awaitingConfirmation: true })
    expect(rows()[0]).toMatchObject({ payment_status: 'pending', external_id: remote[0].reference })
  })

  it('the search gives no clear answer → pending, polling will settle it', async () => {
    onPost = refuse(400, { statusCode: 400, code: 'BAD_REQUEST' })
    onGet = () => json(500, {})
    expect((await pay()).status).toBe(422)
    expect(rows()[0]).toMatchObject({ payment_status: 'pending', external_id: null })
    expect(anomalies().map((a) => [a.anomaly, a.method, a.httpStatus, a.gatewayErrorCode])).toEqual([
      ['request_refused', 'mtn', 400, 'BAD_REQUEST'],
      ['reference_search_failed', 'mtn', 500, null],
    ])
  })

  it('keys refused (401) → failed at once, no search, and an alert naming the credential, never the key (29 Dec)', async () => {
    onPost = refuse(401, { ...KEY_BLOCKED, code: 'INVALID_API_KEY' })
    expect(await pay()).toEqual({ status: 422, body: { error: 'capture_rejected' } })
    expect(rows()[0]).toMatchObject({ payment_status: 'failed', failure_reason: 'unknown', external_id: null })
    expect(feexpay).toHaveBeenCalledTimes(1) // the refused request, no GET
    expect(anomalies().map((a) => [a.anomaly, a.method, a.httpStatus, a.gatewayErrorCode])).toEqual([['request_refused', 'mtn', 401, 'INVALID_API_KEY']])
    expect(vi.mocked(Sentry.captureMessage).mock.calls).toEqual([
      ['Vendor keys refused by the gateway', expect.objectContaining({ level: 'error', extra: { gateway: 'feexpay', gatewayCredentialId: 'cred' } })],
    ])
    expect(Sentry.captureException).not.toHaveBeenCalled()

    // Keys corrected: the same session can be paid.
    onPost = (body) => json(202, { reference: create(body).reference, callback_info: body.callback_info })
    expect((await pay()).body).toEqual({ awaitingConfirmation: true })
  })

  it('FedaPay creation refused for its keys → same alert, no attempt recorded', async () => {
    fake.tables.gateway_credentials[0].gateway = 'fedapay'
    fake.tables.gateways[0].code = 'fedapay'
    Object.assign(fake.tables.gateway_strategies[0], { gateway_code: 'fedapay', initiation_mode: 'create_then_capture' })
    fake.tables.gateway_methods[0].gateway_code = 'fedapay'
    const loadGateway = async () => createFedaPayGateway({ credentialId: 'cred', credentials: { secret_key: 'sk_live_x' }, fetch: async () => json(401, { message: 'Erreur authentification' }) })
    await expect(startNewAttempt('sess', 'click-feda', { ...deps, loadGateway }, choice)).rejects.toThrow()
    expect(rows()).toEqual([])
    expect(alerts()).toEqual(['Vendor keys refused by the gateway'])
  })

  it('403 → an ordinary refusal: searched by our id, no alert about the keys', async () => {
    onPost = refuse(403, { statusCode: 403, code: 'FORBIDDEN' })
    expect((await pay()).status).toBe(422)
    expect(feexpay).toHaveBeenCalledTimes(2)
    expect(alerts()).not.toContain('Vendor keys refused by the gateway')
  })

  it('keys refused while READING an attempt → it stays active: a payment may exist', async () => {
    await pay()
    onGet = () => json(401, KEY_BLOCKED)
    expect(await poll(rows()[0])).toBe('rescheduled')
    expect(rows()[0].payment_status).toBe('pending')
  })
})

describe('refusal shown on the test page (decision of 29 Dec): HTTP status and code, never a text', () => {
  const NAME = 'Kossi Mensah'
  const texts = (transactionId: string) => [
    `Le numéro 90123456 est refusé`, // Togo, 8 digits
    `Numéro +228 90 12 34 56 / 90-12-34-56 invalide`,
    `Compte de ${NAME} bloqué`,
    `callback_info ${transactionId} déjà utilisé`,
  ]

  it.each([0, 1, 2, 3])('gateway text %i → nothing of it reaches the browser, the logs or Sentry', async (i) => {
    session().is_test = true
    let text = ''
    onPost = (body) => {
      text = texts(String(body.callback_info))[i]
      // The same text everywhere a gateway could put it.
      return json(400, { statusCode: 400, code: 'BAD_REQUEST', message: [text], error: text, errors: { phone: [text] } })
    }
    expect(await pay()).toEqual({ status: 422, body: { error: 'capture_rejected', gatewayError: { httpStatus: 400, code: 'BAD_REQUEST' } } })
    for (const piece of [text, '90123456', '90 12 34 56', '90-12-34-56', NAME]) expect(httpBodies.join() + emitted()).not.toContain(piece)
    expect(httpBodies.join()).not.toContain(rows()[0].id)
  })

  it.each([0, 1, 2, 3])('text %i sent AS the error code → code null', async (i) => {
    session().is_test = true
    onPost = (body) => json(400, { code: texts(String(body.callback_info))[i] })
    expect((await pay()).body).toEqual({ error: 'capture_rejected', gatewayError: { httpStatus: 400, code: null } })
  })

  it.each([['90123456'], ['ERR_90123456'], ['7c9e6679-7425-40de-944b-e07fc1f90ae7'], [API_KEY], ['sk_live_abc'], [42]])('%j is not an error code', (value) => {
    expect(errorCode(value)).toBeNull()
  })
})

describe('refusal and reference found at the same time (decision of 29 Dec)', () => {
  /** The gateway refuses, our search finds nothing; `meanwhile` runs just before the failure is written. */
  const refusedWhile = (meanwhile: (tx: Tx) => void) => {
    onPost = () => json(400, { code: 'BAD_REQUEST' })
    onGet = () => {
      onGet = null
      meanwhile(rows()[0])
      return json(404, NOT_FOUND)
    }
  }

  it.each([
    ['PENDING', { awaitingConfirmation: true }, 'processing'],
    ['SUCCESSFUL', { alreadyPaid: true }, 'succeeded'],
    ['FAILED', { error: 'new_attempt_required', failureReason: 'unknown' }, 'failed'],
  ])('reference attached first, payment %s → never failed blindly: the gateway decides', async (status, answer, stored) => {
    refusedWhile((tx) => {
      tx.external_id = create({ callback_info: tx.id, amount: 100 }, { status }).reference
    })
    expect((await pay()).body).toEqual(answer)
    expect(rows()[0]).toMatchObject({ payment_status: stored, external_id: remote[0].reference })
    expect(session().status).toBe(status === 'SUCCESSFUL' ? 'reussie' : 'ouverte')
  })

  /** A refused attempt, failed without a reference; then a search started while it was still pending ends. */
  const searchedAfterFailure = async (over: Record<string, unknown>) => {
    const { attachMissingReference } = await import('../missing-reference')
    onPost = () => json(400, { code: 'BAD_REQUEST' })
    await pay()
    const tx = { ...rows()[0] }
    expect(tx).toMatchObject({ payment_status: 'failed', external_id: null })
    create({ callback_info: tx.id, amount: 100 }, over)
    return attachMissingReference({ ...tx, payment_status: 'pending' } as never, await deps.loadGateway({ id: 'cred', gateway: 'feexpay' }))
  }
  const RECOVERED = 'Payment found on an attempt failed without a reference: recorded as succeeded'

  it('failed first, then found PAID → recorded succeeded, session paid, always alerted (decision of 30 Dec)', async () => {
    expect(await searchedAfterFailure({ status: 'SUCCESSFUL' })).toMatchObject({ outcome: 'attached', row: { payment_status: 'succeeded' } })
    expect(rows()[0]).toMatchObject({ payment_status: 'succeeded', external_id: remote[0].reference, failure_reason: null })
    expect(session().status).toBe('reussie')
    expect(alerts().filter((m) => m === RECOVERED)).toHaveLength(1)
  })

  it('failed first, then found PENDING → active again with its reference, alerted; paid later → polling settles it (decision of 30 Dec)', async () => {
    expect(await searchedAfterFailure({ status: 'PENDING' })).toMatchObject({ outcome: 'attached', row: { payment_status: 'processing' } })
    expect(rows()[0]).toMatchObject({ payment_status: 'processing', external_id: remote[0].reference, failure_reason: null })
    expect(session().status).toBe('ouverte')
    expect(alerts().filter((m) => m === 'Pending payment found on an attempt failed without a reference: active again')).toHaveLength(1)
    expect(alerts()).not.toContain(RECOVERED)

    expect(await poll(rows()[0])).toBe('rescheduled')
    remote[0].status = 'SUCCESSFUL'
    expect(await poll(rows()[0])).toBe('resolved')
    expect(rows()[0].payment_status).toBe('succeeded')
    expect(session().status).toBe('reussie')
  })

  it('failed first, then found with an UNKNOWN status → active again with its reference, alerted: never a failure (31 Dec)', async () => {
    expect(await searchedAfterFailure({ status: 'SOMETHING_NEW' })).toMatchObject({ outcome: 'attached', status: null, row: { payment_status: 'processing' } })
    expect(rows()[0]).toMatchObject({ payment_status: 'processing', external_id: remote[0].reference, failure_reason: null })
    expect(session().status).toBe('ouverte')
    expect(alerts()).toContain('Payment of unknown status found on an attempt failed without a reference: active again')
  })

  it('failed first, then found FAILED → stays failed, reference kept, a human is alerted', async () => {
    expect(await searchedAfterFailure({ status: 'FAILED' })).toMatchObject({ outcome: 'attached', row: { payment_status: 'failed' } })
    expect(rows()[0]).toMatchObject({ payment_status: 'failed', external_id: remote[0].reference })
    expect(session().status).toBe('ouverte')
    expect(alerts()).toContain('Gateway payment found for an attempt already failed')
    expect(alerts()).not.toContain(RECOVERED)
  })

  it.each(
    ['SUCCESSFUL', 'PENDING'].flatMap((status) => [
      [status, 'amount', { amount: 102 }] as const,
      [status, 'currency', { currency: 'XAF' }] as const,
      [status, 'shop', { shop: 'another-shop' }] as const,
    ]),
  )('found %s but %s differs → no proof: failed, without a reference', async (status, _field, over) => {
    expect(await searchedAfterFailure({ status, ...over })).toEqual({ outcome: 'mismatch' })
    expect(rows()[0]).toMatchObject({ payment_status: 'failed', external_id: null })
    expect(session().status).toBe('ouverte')
  })

  it.each(['SUCCESSFUL', 'PENDING'])('found %s but callback_info is not our id → no proof: failed, without a reference', async (status) => {
    onGet = () => json(200, payment({ callback_info: 'someone-else', status }))
    const { attachMissingReference } = await import('../missing-reference')
    const { insertSingleCallAttempt, writeTransactionStatus } = await import('../idempotence')
    const row = await insertSingleCallAttempt({ id: 'tx-failed', attempt_key: 'k', capture_strategy: 'direct', payment_method_id: MTN, session_id: 'sess', space_id: 'space', gateway_credential_id: 'cred', amount: 100, currency: 'XOF' })
    await writeTransactionStatus(row.id, 'pending', 'payment_failed', { failureReason: 'unknown' })
    expect(await attachMissingReference(row, await deps.loadGateway({ id: 'cred', gateway: 'feexpay' }))).toEqual({ outcome: 'mismatch' })
    expect(rows()[0]).toMatchObject({ payment_status: 'failed', external_id: null })
  })

  it('found paid but the write fails → alerted with the ids, never silent', async () => {
    const { attachMissingReference } = await import('../missing-reference')
    onPost = () => json(400, { code: 'BAD_REQUEST' })
    await pay()
    const tx = { ...rows()[0] }
    create({ callback_info: tx.id, amount: 100 }, { status: 'SUCCESSFUL' })
    const from = fake.from.bind(fake)
    let updates = 0
    // The first UPDATE (reference unless failed) passes; the second one is the recovery.
    h.db = { from: (table: string) => {
      const builder = from(table) as unknown as { update: (v: unknown) => unknown }
      const update = builder.update.bind(builder)
      builder.update = (values) => {
        if (++updates === 2) fake.failOnce('transactions', 'update')
        return update(values)
      }
      return builder
    } }
    vi.mocked(Sentry.captureException).mockClear()
    await expect(attachMissingReference({ ...tx, payment_status: 'pending' } as never, await deps.loadGateway({ id: 'cred', gateway: 'feexpay' }))).rejects.toMatchObject({ name: 'SuccessNotRecorded' })
    expect(Sentry.captureException).toHaveBeenCalledWith(expect.anything(), { extra: { transactionId: tx.id, externalId: remote[0].reference, sessionId: 'sess', gatewayStatus: 'succeeded' } })
    expect(rows()[0]).toMatchObject({ payment_status: 'failed', external_id: null })
  })

  it.each(['payment_found_after_refusal', 'pending_payment_found_after_refusal'] as const)('%s cannot be asked for through the ordinary status write', async (event) => {
    const { writeTransactionStatus } = await import('../idempotence')
    await expect(writeTransactionStatus('any', 'failed', event)).rejects.toThrow('recoverFailedAttempt')
  })
})

describe('new attempt while TWO earlier ones are paid (decision of 29 Dec)', () => {
  it('both recorded succeeded, never expired; one double payment reported; nothing sent — one of them had no reference', async () => {
    onPost = (body) => {
      create(body)
      throw new TypeError('fetch failed') // answer lost: no reference
    }
    onGet = () => json(503, {})
    await pay()
    onPost = (body) => json(202, { reference: create(body).reference, callback_info: body.callback_info })
    await pay()
    onGet = null
    expect(rows().map((r) => r.external_id)).toEqual([null, remote[1].reference])
    remote.forEach((p) => (p.status = 'SUCCESSFUL'))

    expect((await pay()).body).toEqual({ alreadyPaid: true })
    expect(posts).toHaveLength(2)
    expect(rows().map((r) => [r.payment_status, r.external_id])).toEqual(remote.map((p) => ['succeeded', p.reference]))
    expect(session().status).toBe('reussie')
    const events = journal().map((l) => l.event)
    expect(events.filter((e) => e === 'double_payment_on_session')).toHaveLength(1)
    expect(journal()).toContainEqual(expect.objectContaining({ event: 'double_payment_on_session', transactionIds: rows().map((r) => r.id) }))
    // Never closed in between, not even for an instant.
    for (const e of ['sibling_expired_by_polling', 'payment_on_closed_attempt']) expect(events).not.toContain(e)
  })
})

describe('a proven payment that cannot be written (decision of 30 Dec)', () => {
  const paidWrite = (table: string, op: string, values?: Record<string, unknown>) => table === 'transactions' && op === 'update' && values?.payment_status === 'succeeded'
  const events = () => journal().map((l) => l.event)
  /** Two attempts, both with their reference, both paid at the gateway. */
  const twoPaid = async () => {
    await pay()
    await pay()
    remote.forEach((p) => (p.status = 'SUCCESSFUL'))
  }
  /** Only the SECOND write of a success fails. */
  const breakSecondSuccess = () => {
    let writes = 0
    fake.failWhile((...op) => paidWrite(...op) && ++writes >= 2)
  }

  it('two successes, the second write fails → error, session untouched, nothing expired; next pass → both recorded, double payment reported', async () => {
    await twoPaid()
    breakSecondSuccess()
    expect(await pay()).toEqual({ status: 200, body: { verificationInProgress: true } })
    expect(posts).toHaveLength(2)
    expect(rows().map((r) => r.payment_status)).toEqual(['succeeded', 'pending'])
    expect(session().status).toBe('ouverte')
    expect(events()).not.toContain('sibling_expired_by_polling')
    expect(alerts()).toContain('Payment proven by the gateway but not recorded: to be tried again')

    fake.failWhile(null)
    expect(await poll(rows()[1])).toBe('resolved')
    expect(rows().map((r) => r.payment_status)).toEqual(['succeeded', 'succeeded'])
    expect(session().status).toBe('reussie')
    expect(journal().filter((l) => l.event === 'double_payment_on_session')).toEqual([expect.objectContaining({ transactionIds: rows().map((r) => r.id) })])
  })

  it('still not written at the LAST polling check → never expired, check not counted, due again', async () => {
    await pay()
    remote[0].status = 'SUCCESSFUL'
    rows()[0].poll_count = 6
    fake.failWhile(paidWrite)
    expect(await poll(rows()[0])).toBe('error')
    expect(rows()[0]).toMatchObject({ payment_status: 'pending', poll_count: 6 })
    expect(new Date(rows()[0].next_poll_at).getTime()).toBeLessThanOrEqual(Date.now() + 2 * 60_000)
    fake.failWhile(null)
    expect(await poll(rows()[0])).toBe('resolved')
    expect(rows()[0].payment_status).toBe('succeeded')
  })

  it('LAST check, found paid by the search but its reference cannot be written → never expired', async () => {
    onPost = (body) => {
      create(body, { status: 'SUCCESSFUL' })
      throw new TypeError('fetch failed')
    }
    await pay()
    rows()[0].poll_count = 6
    fake.failWhile((table, op, values) => table === 'transactions' && op === 'update' && 'external_id' in (values ?? {}))
    expect(await poll(rows()[0])).toBe('error')
    expect(rows()[0]).toMatchObject({ payment_status: 'pending', poll_count: 6 })
    fake.failWhile(null)
    expect(await poll(rows()[0])).toBe('resolved')
    expect(rows()[0].payment_status).toBe('succeeded')
  })

  it('another attempt is paid meanwhile → the unwritten one is not expired as its sibling', async () => {
    await twoPaid()
    const [first, second] = rows()
    fake.failWhile(paidWrite)
    expect(await poll(second)).toBe('error')
    fake.failWhile(null)
    expect(await poll(first)).toBe('resolved')
    expect(rows().map((r) => r.payment_status)).toEqual(['succeeded', 'pending'])
    expect(await poll(rows()[1])).toBe('resolved')
    expect(rows().map((r) => r.payment_status)).toEqual(['succeeded', 'succeeded'])
    expect(events()).toContain('double_payment_on_session')
  })

  it('found paid by the search, but its reference cannot be written → a new click sends nothing', async () => {
    onPost = (body) => {
      create(body, { status: 'SUCCESSFUL' })
      throw new TypeError('fetch failed')
    }
    await pay()
    fake.failWhile((table, op, values) => table === 'transactions' && op === 'update' && 'external_id' in (values ?? {}))
    expect(await pay()).toEqual({ status: 200, body: { verificationInProgress: true } })
    expect(posts).toHaveLength(1)
    expect(rows()).toHaveLength(1)
    fake.failWhile(null)
    expect((await pay()).body).toEqual({ alreadyPaid: true })
  })
})

describe('a single call failed without a reference is searched again before any new request (decision of 31 Dec)', () => {
  /** Refused, nothing found: failed. Then `status` appears at the gateway under our id. */
  const failedThen = async (status: string | null) => {
    const accept = onPost
    onPost = () => json(400, { code: 'BAD_REQUEST' })
    await pay()
    expect(rows()[0]).toMatchObject({ payment_status: 'failed', external_id: null })
    onPost = accept
    posts = []
    if (status) create({ callback_info: rows()[0].id, amount: 100 }, { status })
  }
  const VERIFYING = { status: 200, body: { verificationInProgress: true } }

  it('paid → recovered, already paid, nothing sent', async () => {
    await failedThen('SUCCESSFUL')
    expect((await pay()).body).toEqual({ alreadyPaid: true })
    expect(rows().map((r) => r.payment_status)).toEqual(['succeeded'])
    expect(session().status).toBe('reussie')
    expect(posts).toHaveLength(0)
  })

  it.each(['PENDING', 'SOMETHING_NEW'])('%s → active again; like any pending attempt it does not block the new one', async (status) => {
    await failedThen(status)
    expect((await pay()).body).toEqual({ awaitingConfirmation: true })
    expect(rows().map((r) => r.payment_status)).toEqual(['processing', 'pending'])
    expect(posts).toHaveLength(1)
  })

  it('nothing there → the new request is sent', async () => {
    await failedThen(null)
    expect((await pay()).body).toEqual({ awaitingConfirmation: true })
    expect(posts).toHaveLength(1)
  })

  it.each([
    ['the search fails', () => (onGet = () => json(503, {}))],
    ['the payment found does not match', () => (remote[0].amount = 102)],
    ['the recovery cannot be written', () => fake.failWhile((table, op, values) => table === 'transactions' && op === 'update' && 'external_id' in (values ?? {}))],
  ])('%s → "verification in progress", nothing sent', async (_label, breakIt) => {
    await failedThen('SUCCESSFUL')
    breakIt()
    expect(await pay()).toEqual(VERIFYING)
    expect(posts).toHaveLength(0)
    expect(rows()).toHaveLength(1)
  })

  it('failed more than 30 minutes ago → not searched any more', async () => {
    await failedThen('SUCCESSFUL')
    Object.assign(rows()[0], { updated_at: new Date(Date.now() - 31 * 60_000).toISOString() })
    expect((await pay()).body).toEqual({ awaitingConfirmation: true })
  })
})

describe('a recorded payment is enough to refuse a new request (decision of 30 Dec)', () => {
  it('the session could not follow → still "already paid", on a new click and on reopening', async () => {
    await pay()
    remote[0].status = 'SUCCESSFUL'
    fake.failWhile((table, op) => table === 'checkout_sessions' && op === 'update')
    expect(await poll(rows()[0])).toBe('resolved')
    expect(rows()[0].payment_status).toBe('succeeded')
    expect(session().status).toBe('ouverte')

    expect((await pay()).body).toEqual({ alreadyPaid: true })
    expect(await reopenPayment('sess', deps)).toEqual({ kind: 'already_paid' })
    expect(posts).toHaveLength(1)
    expect(rows()).toHaveLength(1)
  })

  it('the payment is recorded while the new attempt is being prepared → nothing is sent', async () => {
    await pay()
    onGet = () => {
      // Another request records it just after this GET read "pending".
      queueMicrotask(() => Object.assign(rows()[0], { payment_status: 'succeeded', updated_at: new Date(Date.now() + 1_000).toISOString() }))
      return json(200, remote[0])
    }
    expect((await pay()).body).toEqual({ alreadyPaid: true })
    expect(posts).toHaveLength(1)
    expect(rows()).toHaveLength(1)
  })

  it('that check cannot be read → nothing is sent', async () => {
    fake.failWhile((table, op) => table === 'transactions' && op === 'select')
    await expect(pay()).rejects.toMatchObject({ code: '57P01' })
    expect(posts).toHaveLength(0)
  })
})

describe('values a gateway sends that we do not know (decision of 30 Dec): a code, or a fingerprint', () => {
  const NOT_CODES = ['Jean Dupont', '90123456', '1234', '7c9e6679-7425-40de-944b-e07fc1f90ae7', 'c56a4180-65aa-42ec-a945-5fd21dec0538', 'sk_live_abc', 'A'.repeat(65)]
  beforeEach(() => vi.stubEnv('ENCRYPTION_KEY', Buffer.alloc(32, 7).toString('base64')))
  afterEach(() => vi.unstubAllEnvs())
  const all = () => emitted()

  it.each(NOT_CODES)('%s → never sent, a fingerprint instead: FeexPay status and reason', async (value) => {
    await pay()
    const gateway = await deps.loadGateway({ id: 'cred', gateway: 'feexpay' })
    remote[0].status = value
    expect(await gateway.getTransactionStatus(rows()[0].external_id!)).toBeNull()
    Object.assign(remote[0], { status: 'FAILED', reason: value })
    expect(await gateway.getTransactionStatus(rows()[0].external_id!)).toMatchObject({ status: 'failed', failureReason: 'unknown' })
    expect(all()).not.toContain(value)
    expect(JSON.stringify(vi.mocked(Sentry.captureMessage).mock.calls).match(/fingerprint:[0-9a-f]{16}/g)).toHaveLength(2)
  })

  it.each(NOT_CODES)('%s → never sent, a fingerprint instead: FedaPay status, failure code and method', async (value) => {
    const { applyGatewayStatus } = await import('../verify-transaction')
    const { findTransactionByExternalId } = await import('../idempotence')
    fake.tables.gateway_credentials[0].gateway = 'fedapay'
    await fake.from('transactions').insert({ id: 'tx-feda', session_id: 'sess', space_id: 'space', external_id: '123', gateway_credential_id: 'cred', payment_status: 'pending', amount: 100, currency: 'XOF' })
    let over: Record<string, unknown> = { status: value }
    const answer = () => json(200, { 'v1/transaction': { id: 123, status: 'declined', amount: 100, last_error_code: null, merchant_reference: null, payment_token: null, payment_url: null, mode: null, currency: { iso: 'XOF', div: 1 }, ...over } })
    const gateway = createFedaPayGateway({ credentialId: 'cred', credentials: { secret_key: 'sk_live_x' }, fetch: async () => answer() })
    expect(await gateway.getTransactionStatus('123')).toBeNull()
    over = { last_error_code: value, mode: value }
    await applyGatewayStatus((await findTransactionByExternalId('123'))!, (await gateway.getTransactionStatus('123'))!)
    expect(all()).not.toContain(value)
    const sent = JSON.stringify([vi.mocked(Sentry.captureMessage).mock.calls, vi.mocked(Sentry.captureException).mock.calls.map(([e]) => String(e))])
    expect(sent.match(/fingerprint:[0-9a-f]{16}/g)).toHaveLength(3)
  })

  it.each(['NEW_CODE', 'new_mode', 'mtn_open', 'weird_code_42', 'A'.repeat(64)])('%s → a code, sent as is', async (value) => {
    const { codeOrFingerprint } = await import('@/lib/observability/reference-fingerprint')
    expect(codeOrFingerprint(value)).toBe(value)
  })
})

describe('single call — a method that cannot be offered', () => {
  it.each([
    ['disabled by the admin (no widget to fall back on)', { ...choice, paymentMethodId: DISABLED }],
    ['the widget itself, asked by a browser', {}],
    ['a method unknown to this gateway', { ...choice, paymentMethodId: 'nope' }],
  ])('%s → refused, no row, no request', async (_label, over) => {
    expect(await pay(undefined, over)).toEqual({ status: 409, body: { error: 'method_unavailable' } })
    expect(rows()).toHaveLength(0)
    expect(posts).toHaveLength(0)
  })
})

describe('single call — missing reference, later', () => {
  const lose = () => {
    onPost = (body) => {
      create(body)
      throw new TypeError('fetch failed')
    }
  }

  it('reopening finds the payment and never rings the phone again', async () => {
    lose()
    await pay()
    remote[0].status = 'SUCCESSFUL'
    expect(await reopenPayment('sess', deps)).toEqual({ kind: 'already_paid' })
    expect(posts).toHaveLength(1)
  })

  it('new attempt: the previous one, paid without our knowing, is found first → already paid, nothing sent', async () => {
    lose()
    await pay()
    remote[0].status = 'SUCCESSFUL'
    expect((await pay()).body).toEqual({ alreadyPaid: true })
    expect(posts).toHaveLength(1)
  })

  it('new attempt: a previous one that cannot be found NEVER blocks it', async () => {
    onPost = () => json(502, {})
    await pay()
    onPost = (body) => json(202, { reference: create(body).reference, callback_info: body.callback_info })
    expect((await pay()).body).toEqual({ awaitingConfirmation: true })
    expect(rows()).toHaveLength(2)
    expect(journal()).toContainEqual(expect.objectContaining({ event: 'unverifiable_previous_attempt', reason: 'no_reference' }))
  })

  it.each([
    ['another shop', { shop: 'someone-else' }],
    ['another amount', { amount: 5000 }],
    ['no currency', { currency: undefined }],
  ])('payment with our id but %s → never attached, alerted', async (_label, over) => {
    onPost = (body) => {
      create(body, { status: 'SUCCESSFUL', ...over })
      throw new TypeError('fetch failed')
    }
    await pay()
    expect(await poll(rows()[0])).toBe('rescheduled')
    expect(rows()[0]).toMatchObject({ external_id: null, payment_status: 'pending' })
    expect(alerts()).toContain('FeexPay payment found but not attached: it does not match the attempt')
    expect(anomalies()).toContainEqual(expect.objectContaining({ anomaly: 'status_unreadable', method: 'mtn' }))
  })

  it('last check, still nothing → expired, with an alert', async () => {
    onPost = () => json(502, {})
    await pay()
    rows()[0].poll_count = 6
    expect(await poll(rows()[0])).toBe('expired')
    expect(alerts()).toContain('Attempt expired without a gateway reference')
  })
})

describe('single call — sibling of a paid session', () => {
  /** A first attempt whose answer was lost, then a second one that gets paid. */
  async function paidWithLostSibling() {
    onPost = (body) => {
      create(body)
      throw new TypeError('fetch failed')
    }
    onGet = () => json(503, {}) // the gateway cannot be searched meanwhile
    await pay()
    onPost = (body) => json(202, { reference: create(body).reference, callback_info: body.callback_info })
    await pay()
    onGet = null
    const [lost, second] = rows()
    lost.created_at = new Date(Date.now() - 120_000).toISOString()
    lost.next_poll_at = new Date(Date.now() + 600_000).toISOString()
    remote[1].status = 'SUCCESSFUL'
    await poll(second)
    expect(session().status).toBe('reussie')
    return lost
  }

  it('not expired blindly: its check is made due now, and the next run searches it', async () => {
    const lost = await paidWithLostSibling()
    expect(lost.payment_status).toBe('pending')
    expect(new Date(lost.next_poll_at).getTime()).toBeLessThanOrEqual(Date.now())

    remote[0].status = 'PENDING'
    expect(await pollDueAttempts({ deps })).toMatchObject({ selected: 1, expired: 1, errors: 0 })
    expect(rows()[0]).toMatchObject({ payment_status: 'expired', external_id: remote[0].reference })
  })

  it('it was paid too → recorded, double payment reported', async () => {
    const lost = await paidWithLostSibling()
    remote[0].status = 'SUCCESSFUL'
    expect(await poll(lost)).toBe('resolved')
    expect(rows().map((r) => r.payment_status)).toEqual(['succeeded', 'succeeded'])
    expect(journal()).toContainEqual(expect.objectContaining({ event: 'double_payment_on_session', transactionIds: rows().map((r) => r.id) }))
  })

  it('nothing exists for it → expired, with the alert', async () => {
    const lost = await paidWithLostSibling()
    remote.shift()
    expect(await poll(lost)).toBe('expired')
    expect(alerts()).toContain('Attempt expired without a gateway reference')
  })

  it('a payment carries our id but does not match → no usable answer: expired at the last check only (31 Dec)', async () => {
    const lost = await paidWithLostSibling()
    remote[0].amount = 102
    expect(await poll(lost)).toBe('rescheduled')
    expect(rows()[0].payment_status).toBe('pending')
    rows()[0].poll_count = 6
    expect(await poll(rows()[0])).toBe('expired')
  })

  it('no clear answer → kept for the next check, not expired', async () => {
    const lost = await paidWithLostSibling()
    onGet = () => json(503, {})
    expect(await poll(lost)).toBe('rescheduled')
    expect(rows()[0].payment_status).toBe('pending')
  })
})

describe('journal per method (decision of 28 Dec) — both gateways', () => {
  const FULL = { event: 'gateway_anomaly', method: 'mtn', transactionId: expect.any(String), externalId: expect.any(String) }

  it('FeexPay: failed GET, unreadable status, unknown failure code → gateway, method, HTTP status and code', async () => {
    await pay()
    const gateway = await deps.loadGateway({ id: 'cred', gateway: 'feexpay' })
    const ref = rows()[0].external_id!

    onGet = () => json(401, KEY_BLOCKED)
    await expect(gateway.getTransactionStatus(ref)).rejects.toThrow()
    onGet = null
    remote[0].status = 'STRANGE'
    await gateway.getTransactionStatus(ref)
    remote[0].status = 'FAILED'
    remote[0].reason = 'NEW_CODE'
    await gateway.getTransactionStatus(ref)
    remote[0].reason = 'refus pour 2290199887766 buyer@example.test' // a sentence instead of a code
    await gateway.getTransactionStatus(ref)

    expect(anomalies()).toEqual([
      { ...FULL, anomaly: 'status_check_failed', gateway: 'feexpay', httpStatus: 401, gatewayErrorCode: 'API_KEY_BLOCKED', fields: [] },
      { ...FULL, anomaly: 'status_unreadable', gateway: 'feexpay', httpStatus: 200, gatewayErrorCode: 'STRANGE', fields: ['status'] },
      { ...FULL, anomaly: 'unknown_failure_code', gateway: 'feexpay', httpStatus: 200, gatewayErrorCode: 'NEW_CODE' },
      { ...FULL, anomaly: 'unknown_failure_code', gateway: 'feexpay', httpStatus: 200, gatewayErrorCode: expect.stringMatching(/^fingerprint:/) },
    ])
  })

  it('FedaPay: same line for an unknown code, an unknown reported method and a failed GET', async () => {
    const { applyGatewayStatus } = await import('../verify-transaction')
    const { findTransactionByExternalId } = await import('../idempotence')
    fake.tables.gateway_credentials[0].gateway = 'fedapay'
    fake.tables.gateway_methods.push({ ...method(MTN, 'mtn_open', true), gateway_code: 'fedapay' })
    await fake.from('transactions').insert({ id: 'tx-feda', session_id: 'sess', space_id: 'space', external_id: '123', gateway_credential_id: 'cred', payment_method_id: MTN, payment_status: 'pending', amount: 100, currency: 'XOF' })
    let answer = json(200, {
      'v1/transaction': { id: 123, status: 'declined', amount: 100, last_error_code: 'NEW_FEDA_CODE', merchant_reference: null, payment_token: null, payment_url: null, mode: 'new_mode', currency: { iso: 'XOF', div: 1 } },
    })
    const credential = { id: 'cred', gateway: 'fedapay' }
    const gateway = withReadJournal(createFedaPayGateway({ credentialId: 'cred', credentials: { secret_key: 'sk_live_x' }, fetch: async () => answer }), credential)

    const status = await gateway.getTransactionStatus('123')
    await applyGatewayStatus((await findTransactionByExternalId('123'))!, status!)
    answer = json(500, { message: 'panne pour buyer@example.test' })
    await expect(gateway.getTransactionStatus('123')).rejects.toThrow()

    const line = { event: 'gateway_anomaly', gateway: 'fedapay', method: 'mtn_open', transactionId: 'tx-feda', externalId: '123' }
    expect(anomalies()).toEqual([
      { ...line, anomaly: 'unknown_failure_code', httpStatus: 200, gatewayErrorCode: 'NEW_FEDA_CODE' },
      { ...line, anomaly: 'unknown_reported_method', httpStatus: 200, gatewayErrorCode: 'new_mode' },
      { ...line, anomaly: 'status_check_failed', httpStatus: 500, gatewayErrorCode: null, fields: [] },
    ])
  })
})
