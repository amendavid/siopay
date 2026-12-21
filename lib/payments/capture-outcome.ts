/**
 * Outcome of a failed direct capture call (decision of 9 Dec), for any
 * gateway (FedaPay today, FeexPay in S5): only the HTTP status the gateway
 * returned matters, never its message.
 *
 * - `rejected`: a clear refusal (4xx — invalid number, request refused...).
 *   The request was NOT sent to the phone: a new attempt can be offered at once.
 * - `uncertain`: timeout, network error, 5xx, 408, unreadable response, or
 *   anything without a status. The request MAY have reached the phone: the
 *   buyer is told to check it, the attempt stays pending and polling settles
 *   it — a second request could mean a second prompt and a double payment.
 */
export type CaptureOutcome = 'rejected' | 'uncertain'

export function classifyCaptureError(err: unknown): CaptureOutcome {
  // Refused locally, before any request: nothing can have reached the phone.
  if ((err as { notSent?: unknown } | null)?.notSent === true) return 'rejected'
  const status = (err as { status?: unknown } | null)?.status
  if (typeof status !== 'number') return 'uncertain'
  // 408: the gateway gave up waiting for us — it may still have acted.
  if (status >= 400 && status < 500 && status !== 408) return 'rejected'
  return 'uncertain'
}
