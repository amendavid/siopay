import { createServerClient } from '@/lib/db/client'

export type CaptureStrategy = 'direct' | 'widget' | 'redirect'

export interface ResolvedCapture {
  strategy: CaptureStrategy
  /** The method's identifier at the gateway (capabilities); null if the gateway has no capability for it. */
  gatewayMethodCode: string | null
}

/**
 * The one place that decides how a payment method is captured (decisions of
 * 9 Dec): vendor preference if the admin allows it → admin policy → widget if
 * possible. Driven by data only (capabilities, policy, preference): no country
 * or operator name here. The database already refuses any strategy outside
 * the capabilities; a disabled method only loses direct capture — the widget
 * is never restricted.
 */
export async function resolveCaptureStrategy(gatewayCode: string, paymentMethodId: string, spaceId: string): Promise<ResolvedCapture> {
  const db = createServerClient()

  const { data: capability, error: capabilityError } = await db
    .from('gateway_methods')
    .select('gateway_method_code')
    .eq('gateway_code', gatewayCode)
    .eq('payment_method_id', paymentMethodId)
    .maybeSingle()
  if (capabilityError) throw capabilityError
  if (!capability) return { strategy: 'widget', gatewayMethodCode: null }
  const gatewayMethodCode = capability.gateway_method_code

  const [{ data: strategies, error: strategiesError }, { data: policy, error: policyError }] = await Promise.all([
    db.from('gateway_method_strategies').select('strategy').eq('gateway_code', gatewayCode).eq('payment_method_id', paymentMethodId),
    db
      .from('gateway_method_policies')
      .select('strategy, is_enabled, allow_vendor_preference')
      .eq('gateway_code', gatewayCode)
      .eq('payment_method_id', paymentMethodId)
      .maybeSingle(),
  ])
  if (strategiesError) throw strategiesError
  if (policyError) throw policyError
  const possible = new Set(strategies.map((s) => s.strategy as CaptureStrategy))

  let chosen: CaptureStrategy | null = null
  if (policy) {
    if (policy.allow_vendor_preference) {
      const { data: preference, error: preferenceError } = await db
        .from('space_gateway_method_preferences')
        .select('strategy')
        .eq('space_id', spaceId)
        .eq('gateway_code', gatewayCode)
        .eq('payment_method_id', paymentMethodId)
        .maybeSingle()
      if (preferenceError) throw preferenceError
      chosen = (preference?.strategy as CaptureStrategy | undefined) ?? null
    }
    chosen ??= policy.strategy as CaptureStrategy
    // Disabling a method blocks direct capture only.
    if (chosen === 'direct' && !policy.is_enabled) chosen = null
  }

  if (chosen && possible.has(chosen)) return { strategy: chosen, gatewayMethodCode }
  const fallback: CaptureStrategy = possible.has('widget') || !possible.has('redirect') ? 'widget' : 'redirect'
  return { strategy: fallback, gatewayMethodCode }
}
