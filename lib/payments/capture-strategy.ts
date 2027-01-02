import { createServerClient } from '@/lib/db/client'

export type CaptureStrategy = 'direct' | 'widget' | 'redirect'

export type InitiationMode = 'create_then_capture' | 'single_call'

export interface ResolvedCapture {
  /** Null: the method is known but cannot be offered (disabled, and no widget to fall back on). */
  strategy: CaptureStrategy | null
  /** The method's identifier at the gateway (capabilities); null if the gateway has no capability for it. */
  gatewayMethodCode: string | null
}

export interface ResolvedMethod extends ResolvedCapture {
  paymentMethodId: string
  name: string
}

/** Which methods to resolve: given ids (a click), or every method of a country (step 2). */
export type MethodFilter = { paymentMethodIds: string[] } | { countryCode: string }

interface Policy {
  strategy: string
  is_enabled: boolean
  allow_vendor_preference: boolean
}

// One PostgREST request for every method: capabilities, the strategies they
// allow, and — embedded under the strategy they point to (both reference
// gateway_method_strategies) — the admin policy and this space's preference.
// (A single literal: the generated types parse it.)
const SELECT =
  'payment_method_id, gateway_method_code, payment_methods!inner(name, country_code), gateway_method_strategies(strategy, gateway_method_policies(strategy, is_enabled, allow_vendor_preference), space_gateway_method_preferences(strategy, space_id))' as const

const asArray = <T>(value: T | T[] | null | undefined): T[] => (value == null ? [] : Array.isArray(value) ? value : [value])

/**
 * The one place that decides how a payment method is captured (decisions of
 * 9 Dec): vendor preference if the admin allows it → admin policy → widget if
 * possible. Driven by data only (capabilities, policy, preference): no country
 * or operator name here. The database already refuses any strategy outside
 * the capabilities. A disabled method loses direct capture and redirection;
 * the widget is never restricted. Null when nothing is left (decision of 24
 * Dec: a disabled method never falls back on a widget that does not exist).
 */
export function decideCaptureStrategy(possible: ReadonlySet<CaptureStrategy>, policy: Policy | null, preference: string | null): CaptureStrategy | null {
  let chosen: CaptureStrategy | null = null
  if (policy) {
    if (policy.allow_vendor_preference) chosen = (preference as CaptureStrategy | null) ?? null
    chosen ??= policy.strategy as CaptureStrategy
    if (chosen !== 'widget' && !policy.is_enabled) chosen = null
  }
  if (chosen && possible.has(chosen)) return chosen
  if (possible.has('widget')) return 'widget'
  return !policy && possible.has('redirect') ? 'redirect' : null
}

/**
 * Resolves several methods with ONE database read (21 Dec, performance),
 * then decides each in memory with decideCaptureStrategy. Methods without
 * any capability at this gateway are absent from the result.
 */
export async function resolveCaptureStrategies(gatewayCode: string, spaceId: string, filter: MethodFilter): Promise<ResolvedMethod[]> {
  const db = createServerClient()
  let query = db
    .from('gateway_methods')
    .select(SELECT)
    .eq('gateway_code', gatewayCode)
    .eq('gateway_method_strategies.space_gateway_method_preferences.space_id', spaceId)
  query = 'paymentMethodIds' in filter ? query.in('payment_method_id', filter.paymentMethodIds) : query.eq('payment_methods.country_code', filter.countryCode)
  // Explicit order (decision of 23 Dec): the methods come back in the same
  // order whatever the PostgREST version. The gateway identifier is unique
  // per gateway (0034), so the order is total; own columns only, no new syntax.
  const { data, error } = await query.order('gateway_method_code').order('payment_method_id')
  if (error) throw error

  return data.map((row) => {
    const strategies = asArray(row.gateway_method_strategies)
    const possible = new Set(strategies.map((s) => s.strategy as CaptureStrategy))
    const policy = strategies.flatMap((s) => asArray<Policy>(s.gateway_method_policies))[0] ?? null
    const preference = strategies.flatMap((s) => asArray(s.space_gateway_method_preferences)).find((p) => p.space_id === spaceId)?.strategy ?? null
    return {
      paymentMethodId: row.payment_method_id,
      name: row.payment_methods.name,
      gatewayMethodCode: row.gateway_method_code,
      strategy: decideCaptureStrategy(possible, policy, preference),
    }
  })
}

/** One method — the one the buyer clicked, re-resolved server-side. Same read, same decision. */
export async function resolveCaptureStrategy(gatewayCode: string, paymentMethodId: string, spaceId: string): Promise<ResolvedCapture> {
  const [resolved] = await resolveCaptureStrategies(gatewayCode, spaceId, { paymentMethodIds: [paymentMethodId] })
  if (!resolved) return { strategy: 'widget', gatewayMethodCode: null }
  return { strategy: resolved.strategy, gatewayMethodCode: resolved.gatewayMethodCode }
}

/**
 * What the gateway itself can do, and how each strategy starts a payment
 * (gateway_strategies, 0040). No `widget` entry: the gateway has no widget.
 */
export async function loadGatewayStrategies(gatewayCode: string): Promise<ReadonlyMap<CaptureStrategy, InitiationMode>> {
  const db = createServerClient()
  const { data, error } = await db.from('gateway_strategies').select('strategy, initiation_mode').eq('gateway_code', gatewayCode)
  if (error) throw error
  return new Map(data.map((row) => [row.strategy as CaptureStrategy, row.initiation_mode as InitiationMode]))
}

/**
 * Domain of the page where the gateway lists the payment methods itself: it
 * serves "Autre moyen de paiement" when the gateway has no widget (decision of
 * 31 Dec). Null: no such page, that choice is hidden and refused (FeexPay).
 */
export async function loadHostedPageDomain(gatewayCode: string): Promise<string | null> {
  const db = createServerClient()
  const { data, error } = await db.from('gateway_strategies').select('hosted_page_domain').eq('gateway_code', gatewayCode).eq('strategy', 'redirect').maybeSingle()
  if (error) throw error
  return data?.hosted_page_domain ?? null
}
