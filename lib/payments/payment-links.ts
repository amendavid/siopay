import * as Sentry from '@sentry/nextjs'
import { createServerClient } from '@/lib/db/client'
import { safeError } from '@/lib/observability/safe-error'
import type { GatewayLinks } from './gateway'
import { logGatewayAnomaly } from './gateway-journal'

/** Links checked by acceptPaymentLinks: what the browser may receive. */
export interface PaymentLinks {
  url: string
  /** Opens an application on the phone; `url` stays available there as a fallback. */
  mobileUrl: string | null
}

export interface LinkSource {
  gateway: string
  /** Null on the hosted page, where no method was chosen. */
  method: string | null
  paymentMethodId: string | null
  hostedPageDomain: string | null
  transactionId: string
  externalId: string
  sessionId: string
}

function httpsUrl(value: string | null | undefined): URL | null {
  if (typeof value !== 'string' || !URL.canParse(value)) return null
  const url = new URL(value)
  return url.protocol === 'https:' && !url.username && !url.password ? url : null
}

/**
 * Payment links received from a gateway (decision of 28 Dec): one that is
 * missing, malformed or not HTTPS is blocked; one on an unknown domain is
 * followed all the same and leaves a journal line, so that the list (data, per
 * method) can be updated. Null when nothing can be opened. Never logs a link.
 */
export async function acceptPaymentLinks(links: GatewayLinks | null, source: LinkSource): Promise<PaymentLinks | null> {
  const { paymentMethodId, hostedPageDomain, ...ids } = source
  const line = { ...ids, httpStatus: null, gatewayErrorCode: null }
  const url = httpsUrl(links?.url)
  const mobileUrl = httpsUrl(links?.mobileUrl)
  const blocked = [...(url ? [] : ['url']), ...(links?.mobileUrl != null && !mobileUrl ? ['mobile_url'] : [])]
  if (blocked.length > 0) logGatewayAnomaly('payment_link_blocked', { ...line, fields: blocked })

  const main = url ?? mobileUrl
  if (!main) return null
  const known = hostedPageDomain ? [hostedPageDomain] : await knownDomains(source.gateway, paymentMethodId)
  const hosts = new Set([main.hostname, ...(mobileUrl ? [mobileUrl.hostname] : [])])
  for (const domain of hosts) {
    if (!known.some((k) => domain === k || domain.endsWith(`.${k}`))) logGatewayAnomaly('unknown_payment_domain', { ...line, domain })
  }
  return { url: main.href, mobileUrl: mobileUrl?.href ?? null }
}

/** Only feeds a journal line: a failed read never stops the buyer. */
async function knownDomains(gateway: string, paymentMethodId: string | null): Promise<string[]> {
  if (!paymentMethodId) return []
  try {
    const db = createServerClient()
    const { data, error } = await db
      .from('gateway_methods')
      .select('payment_link_domains')
      .eq('gateway_code', gateway)
      .eq('payment_method_id', paymentMethodId)
      .maybeSingle()
    if (error) throw error
    return data?.payment_link_domains ?? []
  } catch (err) {
    Sentry.captureException(safeError(err), { level: 'warning', extra: { gateway } })
    return []
  }
}

/** Kept server-side for reopening the attempt with the SAME link. A failure is alerted: the buyer can still pay now. */
export async function savePaymentLinks(transactionId: string, links: PaymentLinks): Promise<void> {
  try {
    const db = createServerClient()
    const { error } = await db.from('transaction_payment_links').insert({ transaction_id: transactionId, url: links.url, mobile_url: links.mobileUrl })
    if (error) throw error
  } catch (err) {
    Sentry.captureException(safeError(err), { extra: { transactionId } })
  }
}

export async function loadPaymentLinks(transactionId: string): Promise<PaymentLinks | null> {
  const db = createServerClient()
  const { data, error } = await db.from('transaction_payment_links').select('url, mobile_url').eq('transaction_id', transactionId).maybeSingle()
  if (error) throw error
  return data && { url: data.url, mobileUrl: data.mobile_url }
}
