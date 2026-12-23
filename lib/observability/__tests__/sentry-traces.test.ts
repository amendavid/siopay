import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, it, expect, vi } from 'vitest'
import { sentryTracesSampler, TRACES_SAMPLE_RATE } from '../sentry-traces'

const root = resolve(__dirname, '../../..')
type Ctx = Parameters<typeof sentryTracesSampler>[0]

/** A sampling context; `inherited` = the incoming trace's decision (undefined: none). */
function ctx(fields: Partial<Ctx>, inherited?: number): Ctx {
  const inheritOrSampleWith = vi.fn((fallback: number) => inherited ?? fallback)
  return { name: '', ...fields, inheritOrSampleWith } as Ctx
}

describe('Sentry traces: 0.1 for pages and routes, never the polling cron (decision of 23 Dec)', () => {
  const cronShapes: [string, Partial<Ctx>][] = [
    ['span name', { name: 'POST /api/cron/poll-payments' }],
    ['http.route', { name: 'POST', attributes: { 'http.route': '/api/cron/poll-payments' } }],
    ['url.path', { name: 'POST', attributes: { 'url.path': '/api/cron/poll-payments' } }],
    ['http.target with a query', { name: 'POST', attributes: { 'http.target': '/api/cron/poll-payments?x=1' } }],
    ['full URL of the request', { name: 'POST', normalizedRequest: { url: 'https://app.siopay.io/api/cron/poll-payments' } }],
    ['trailing slash', { name: 'POST /api/cron/poll-payments/' }],
  ]

  it.each(cronShapes)('the cron route is never sampled (%s), even inside a sampled trace', (_shape, fields) => {
    for (const inherited of [undefined, 0, 1]) {
      const c = ctx(fields, inherited)
      expect(sentryTracesSampler(c)).toBe(0)
      expect(c.inheritOrSampleWith).not.toHaveBeenCalled()
    }
  })

  it('pages and other routes: 0.1, or the incoming trace decision', () => {
    for (const name of ['POST /api/webhooks/fedapay', 'GET /test-checkout', 'POST /api/checkout/abc/payment/attempts', '/']) {
      expect(sentryTracesSampler(ctx({ name }))).toBe(TRACES_SAMPLE_RATE)
      expect(sentryTracesSampler(ctx({ name }, 1))).toBe(1)
    }
    expect(TRACES_SAMPLE_RATE).toBe(0.1)
  })

  it('only the exact route: a look-alike path is sampled normally', () => {
    expect(sentryTracesSampler(ctx({ name: 'POST /api/cron/poll-payments-other' }))).toBe(TRACES_SAMPLE_RATE)
    expect(sentryTracesSampler(ctx({ name: 'GET /docs', attributes: { 'url.path': '/docs/api/cron/poll-payments' } }))).toBe(TRACES_SAMPLE_RATE)
  })

  it.each(['sentry.server.config.ts', 'sentry.edge.config.ts', 'instrumentation-client.ts'])('%s uses the shared sampler and no fixed tracesSampleRate', (file) => {
    const source = readFileSync(resolve(root, file), 'utf8')
    expect(source).toContain('tracesSampler: sentryTracesSampler')
    expect(source).not.toMatch(/tracesSampleRate\s*:/)
  })
})
