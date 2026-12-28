import { createServerClient } from '@/lib/db/client'
import { maskPersonalData } from '@/lib/observability/safe-error'
import { gatewayRefusalOf } from './gateway'

/**
 * Journal per payment method (decision of 28 Dec): every error or unexpected
 * answer of a gateway leaves ONE line with the gateway, the method, the HTTP
 * status and the gateway's error code, so that one method can be diagnosed
 * with the vendor or the buyer of its country.
 */
export type GatewayAnomaly =
  | 'request_refused' // clear refusal (4xx) of a creation, a capture or a single call
  | 'request_uncertain' // timeout, network, 5xx, unreadable answer: the phone may ring
  | 'status_check_failed' // the authenticated GET failed
  | 'reference_search_failed' // the search by our id failed
  | 'status_unreadable' // unknown status, or an answer that does not match the attempt
  | 'unknown_failure_code'
  | 'unknown_reported_method'
  | 'unexpected_payment_url' // a direct payment answered with a link to open

export interface GatewayAnomalyLine {
  gateway: string
  /** gateway_methods.gateway_method_code; null when no method was chosen (widget) or it could not be read. */
  method: string | null
  httpStatus: number | null
  /** The gateway's own code or identifier, when it has the shape of one. */
  gatewayErrorCode: string | null
  /** What differs or was contested: field NAMES only. */
  fields?: string[]
  transactionId: string | null
  externalId: string | null
  sessionId?: string
}

const CODE = /^[A-Za-z][A-Za-z0-9_.-]{0,99}$/
const FIELD = /^[A-Za-z][A-Za-z0-9_.[\]-]{0,59}$/

/** A gateway's code is repeated only if it looks like a code: a free text could quote the buyer. */
function codeOnly(value: string | null): string | null {
  if (value === null) return null
  return CODE.test(value) && maskPersonalData(value) === value ? value : '(not a code)'
}

/** Never the gateway's message, a payload, a URL, a phone number, a key or a token. */
export function logGatewayAnomaly(anomaly: GatewayAnomaly, line: GatewayAnomalyLine): void {
  console.warn(
    JSON.stringify({
      event: 'gateway_anomaly',
      anomaly,
      ...line,
      gatewayErrorCode: codeOnly(line.gatewayErrorCode),
      ...(line.fields ? { fields: line.fields.filter((name) => FIELD.test(name)) } : {}),
    }),
  )
}

/** HTTP status, code and field names carried by a gateway error. */
export function anomalyOf(err: unknown): Pick<GatewayAnomalyLine, 'httpStatus' | 'gatewayErrorCode' | 'fields'> {
  const refusal = gatewayRefusalOf(err)
  const status = (err as { status?: unknown } | null)?.status
  return {
    httpStatus: refusal?.httpStatus ?? (typeof status === 'number' ? status : null),
    gatewayErrorCode: refusal?.code ?? null,
    fields: refusal?.fields.map((field) => field.name) ?? [],
  }
}

/**
 * Same line for an attempt already stored: its method is read from our data.
 * Never throws — a journal that fails must not change a payment's outcome.
 */
export async function logAttemptAnomaly(anomaly: GatewayAnomaly, line: Omit<GatewayAnomalyLine, 'method'>): Promise<void> {
  logGatewayAnomaly(anomaly, { ...line, method: await methodCodeOf(line.gateway, line.transactionId) })
}

async function methodCodeOf(gateway: string, transactionId: string | null): Promise<string | null> {
  if (transactionId === null) return null
  try {
    const db = createServerClient()
    const { data: attempt } = await db.from('transactions').select('payment_method_id').eq('id', transactionId).maybeSingle()
    if (!attempt?.payment_method_id) return null
    const { data: method } = await db
      .from('gateway_methods')
      .select('gateway_method_code')
      .eq('gateway_code', gateway)
      .eq('payment_method_id', attempt.payment_method_id)
      .maybeSingle()
    return method?.gateway_method_code ?? null
  } catch {
    return null
  }
}
