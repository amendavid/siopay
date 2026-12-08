import { createServerClient } from '@/lib/db/client'
import type { PaymentGateway } from './gateway'
import { loadGateway as loadRegisteredGateway } from './gateways'
import { verifyAndFetchStatus, type VerifyResult } from './verify-transaction'
import { parseIncomingWebhook } from './webhook-schemas'

export interface WebhookDeps {
  loadGateway: (credential: { id: string; gateway: string }) => Promise<PaymentGateway>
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
): Promise<VerifyResult | null> {
  const parsed = parseIncomingWebhook(gateway, rawBody)
  if (!parsed) return null

  // The reference must belong to an attempt made through THIS gateway;
  // otherwise it is unknown here and nothing is called.
  const credential = await credentialForReference(gateway, parsed.externalId)
  if (!credential) return null

  // Credentials are loaded (decrypted) only if verifyAndFetchStatus actually
  // needs an outbound call — never for a terminal or throttled reference.
  const provider = {
    getTransactionStatus: async (externalId: string) => (await deps.loadGateway(credential)).getTransactionStatus(externalId),
  }
  return verifyAndFetchStatus(parsed.externalId, provider)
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
