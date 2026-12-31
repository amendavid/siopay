import * as Sentry from '@sentry/nextjs'
import { createServerClient } from '@/lib/db/client'
import { codeOrFingerprint } from '@/lib/observability/reference-fingerprint'
import type { TransactionRow } from './idempotence'
import { logAttemptAnomaly } from './gateway-journal'

/**
 * Stores the payment method the gateway says was used (decision of 9 Dec):
 * the raw identifier as returned, never altered, plus our method when that
 * identifier is a known capability (the same data used to send a direct
 * capture). Informational only: it NEVER takes part in validating a payment,
 * and the initiated method (payment_method_id) is left untouched. An unknown
 * identifier is a warning, never an error.
 */
export async function recordReportedMethod(tx: TransactionRow, reportedMethod: string | undefined): Promise<void> {
  if (!reportedMethod || !tx.gateway_credential_id) return
  const db = createServerClient()

  const { data: current, error: currentError } = await db
    .from('transactions')
    .select('reported_payment_method_raw')
    .eq('id', tx.id)
    .single()
  if (currentError) throw currentError
  if (current.reported_payment_method_raw === reportedMethod) return

  const { data: credential, error: credentialError } = await db
    .from('gateway_credentials')
    .select('gateway')
    .eq('id', tx.gateway_credential_id)
    .single()
  if (credentialError) throw credentialError

  const { data: known, error: knownError } = await db
    .from('gateway_methods')
    .select('payment_method_id')
    .eq('gateway_code', credential.gateway)
    .eq('gateway_method_code', reportedMethod)
    .maybeSingle()
  if (knownError) throw knownError

  const { error: updateError } = await db
    .from('transactions')
    .update({ reported_payment_method_raw: reportedMethod, reported_payment_method_id: known?.payment_method_id ?? null })
    .eq('id', tx.id)
  if (updateError) throw updateError

  if (!known) {
    Sentry.captureMessage('Unknown payment method reported by the gateway', {
      level: 'warning',
      extra: { gateway: credential.gateway, identifier: codeOrFingerprint(reportedMethod), transactionId: tx.id },
    })
    await logAttemptAnomaly('unknown_reported_method', {
      gateway: credential.gateway,
      httpStatus: 200,
      gatewayErrorCode: reportedMethod,
      transactionId: tx.id,
      externalId: tx.external_id,
    })
  }
}
