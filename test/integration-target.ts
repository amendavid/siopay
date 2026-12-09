/**
 * Integration tests write to the database they target. Since 9 Dec (decision
 * of Amen) they never run against production: they read .env.test.local only
 * and refuse to start when the Supabase URL is the production project, whose
 * ref comes from SUPABASE_PRODUCTION_REF (a variable, never hard-coded).
 * Fail safe: an unknown target is refused too. Messages never echo the URL
 * or the ref.
 */
export class ProductionTargetError extends Error {
  name = 'ProductionTargetError'
}

export function assertIntegrationTarget(env: Record<string, string | undefined>): void {
  const productionRef = env.SUPABASE_PRODUCTION_REF?.trim().toLowerCase()
  if (!productionRef) {
    throw new ProductionTargetError('SUPABASE_PRODUCTION_REF is not set: integration tests refuse to run without knowing which project is production')
  }
  const url = env.NEXT_PUBLIC_SUPABASE_URL
  if (!url) throw new ProductionTargetError('NEXT_PUBLIC_SUPABASE_URL is not set: no integration test target')

  let host: string
  try {
    host = new URL(url).hostname.toLowerCase()
  } catch {
    throw new ProductionTargetError('NEXT_PUBLIC_SUPABASE_URL is not a valid URL')
  }
  if (host.split('.')[0] === productionRef) {
    throw new ProductionTargetError('NEXT_PUBLIC_SUPABASE_URL points to the PRODUCTION project: integration tests refuse to start')
  }
}
