/**
 * Public address of this deployment, from the variables Vercel sets: the
 * production domain, or the branch's stable address on a preview. Null
 * elsewhere (local, tests): a gateway could not reach us anyway.
 */
function baseUrl(env: Record<string, string | undefined>): string | null {
  const host = env.VERCEL_ENV === 'production' ? env.VERCEL_PROJECT_PRODUCTION_URL : env.VERCEL_ENV === 'preview' ? env.VERCEL_BRANCH_URL : undefined
  return host ? `https://${host}` : null
}

/**
 * Webhook address sent to a gateway with a payment. A preview is protected by
 * Vercel: its address carries the project's automation bypass secret, so it
 * must never be logged. Never in production, which is not protected.
 */
export function gatewayWebhookUrl(gateway: string, env: Record<string, string | undefined> = process.env): string | null {
  const base = baseUrl(env)
  if (!base) return null
  const url = new URL(`/api/webhooks/${gateway}`, base)
  if (env.VERCEL_ENV === 'preview' && env.VERCEL_AUTOMATION_BYPASS_SECRET) {
    url.searchParams.set('x-vercel-protection-bypass', env.VERCEL_AUTOMATION_BYPASS_SECRET)
  }
  return url.href
}

/** Where the buyer comes back after a redirection. The session is in the path: gateways add their own parameters, never read. */
export function paymentReturnUrl(sessionId: string, env: Record<string, string | undefined> = process.env): string | null {
  const base = baseUrl(env)
  return base && new URL(`/checkout/${sessionId}/return`, base).href
}
