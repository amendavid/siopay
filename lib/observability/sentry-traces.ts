import type { init } from '@sentry/nextjs'

type TracesSampler = NonNullable<NonNullable<Parameters<typeof init>[0]>['tracesSampler']>
type SamplingContext = Parameters<TracesSampler>[0]

/**
 * Traces kept for pages and routes (decision of 23 Dec): 0.1. At 1, the
 * minute cron alone produced 1,440 traces a day (~43,000 a month), above the
 * free plan's trace quota.
 */
export const TRACES_SAMPLE_RATE = 0.1

/** Routes never traced (decision of 23 Dec): the polling cron, called every minute. */
export const NEVER_TRACED_PATHS = ['/api/cron/poll-payments'] as const

/** Path of a span name ("POST /api/x"), a URL or a bare path; null otherwise. */
function pathOf(value: unknown): string | null {
  if (typeof value !== 'string' || value === '') return null
  const candidate = value.includes(' ') ? value.slice(value.lastIndexOf(' ') + 1) : value
  try {
    return new URL(candidate, 'http://path.invalid').pathname
  } catch {
    return null
  }
}

function isNeverTraced(ctx: SamplingContext): boolean {
  const attributes = ctx.attributes ?? {}
  const candidates = [ctx.name, attributes['http.route'], attributes['url.path'], attributes['http.target'], attributes['url.full'], ctx.normalizedRequest?.url, ctx.location?.pathname]
  return candidates.some((value) => {
    const path = pathOf(value)
    return path !== null && NEVER_TRACED_PATHS.some((never) => path === never || path.startsWith(`${never}/`))
  })
}

/**
 * The one sampler of the three Sentry configs (server, edge, browser). The
 * cron is never sampled, even inside a sampled trace; everything else follows
 * the incoming trace's decision, or 0.1. Cron monitor check-ins
 * (Sentry.withMonitor) are not traces: they are unaffected.
 */
export const sentryTracesSampler: TracesSampler = (ctx) => {
  if (isNeverTraced(ctx)) return 0
  return ctx.inheritOrSampleWith(TRACES_SAMPLE_RATE)
}
