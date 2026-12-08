import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { readFileSync } from 'fs'
import { resolve } from 'path'

vi.mock('@sentry/nextjs', () => ({
  captureException: vi.fn(),
  captureMessage: vi.fn(),
  withMonitor: vi.fn((_slug: string, callback: () => unknown) => callback()),
}))
import * as Sentry from '@sentry/nextjs'

vi.mock('@/lib/payments/polling', () => ({ pollDueAttempts: vi.fn() }))
import { pollDueAttempts } from '@/lib/payments/polling'
const mockPoll = vi.mocked(pollDueAttempts)

import { POST } from '../poll-payments/route'

const SECRET = 'test-cron-secret-value-0123456789abcdef'
const SUMMARY = { selected: 2, checked: 2, skipped: 0, resolved: 1, rescheduled: 1, expired: 0, errors: 0, lateByMs: 0 }

function call(authorization?: string): Promise<Response> {
  const headers = new Headers()
  if (authorization !== undefined) headers.set('authorization', authorization)
  return POST(new Request('https://siopay.test/api/cron/poll-payments', { method: 'POST', headers }))
}

let saved: string | undefined
let savedVercelEnv: string | undefined
let consoleSpies: ReturnType<typeof vi.spyOn>[] = []
beforeEach(() => {
  vi.clearAllMocks()
  saved = process.env.CRON_SECRET
  process.env.CRON_SECRET = SECRET
  savedVercelEnv = process.env.VERCEL_ENV
  process.env.VERCEL_ENV = 'production'
  mockPoll.mockResolvedValue(SUMMARY)
  consoleSpies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m))
})
afterEach(() => {
  if (saved === undefined) delete process.env.CRON_SECRET
  else process.env.CRON_SECRET = saved
  if (savedVercelEnv === undefined) delete process.env.VERCEL_ENV
  else process.env.VERCEL_ENV = savedVercelEnv
  consoleSpies.forEach((s) => s.mockRestore())
})

function nothingLeaked(...extra: unknown[]): void {
  const out = JSON.stringify([
    vi.mocked(Sentry.captureException).mock.calls.map(([e, c]) => [String(e), c]),
    vi.mocked(Sentry.captureMessage).mock.calls,
    consoleSpies.map((s) => s.mock.calls.map((c) => c.map(String))),
    ...extra,
  ])
  expect(out).not.toContain(SECRET)
}

describe('POST /api/cron/poll-payments', () => {
  it('right secret, production deployment → one polling pass inside the single "poll-payments" Sentry Crons check-in, answers counts only', async () => {
    const res = await call(`Bearer ${SECRET}`)
    const body = await res.json()

    expect(res.status).toBe(200)
    expect(body).toEqual(SUMMARY)
    expect(mockPoll).toHaveBeenCalledTimes(1)
    expect(Sentry.withMonitor).toHaveBeenCalledWith(
      'poll-payments',
      expect.any(Function),
      expect.objectContaining({ schedule: { type: 'crontab', value: '* * * * *' } }),
    )
    nothingLeaked(body)
  })

  it.each([
    ['no Authorization header', undefined],
    ['empty bearer', 'Bearer '],
    ['wrong secret, same length', `Bearer ${SECRET.slice(0, -1)}x`],
    ['wrong secret, other length', 'Bearer nope'],
    ['secret without the Bearer scheme', SECRET],
    ['other scheme', `Basic ${SECRET}`],
  ])('%s → 401, no polling', async (_label, authorization) => {
    const res = await call(authorization)
    expect(res.status).toBe(401)
    expect(await res.text()).not.toContain(SECRET)
    expect(mockPoll).not.toHaveBeenCalled()
    nothingLeaked()
  })

  it.each([['unset', undefined], ['empty', '']])('CRON_SECRET %s on the server → 401 for everyone, misconfiguration reported', async (_l, value) => {
    if (value === undefined) delete process.env.CRON_SECRET
    else process.env.CRON_SECRET = value

    const res = await call('Bearer ')

    expect(res.status).toBe(401)
    expect(mockPoll).not.toHaveBeenCalled()
    expect(Sentry.captureMessage).toHaveBeenCalledWith(expect.stringContaining('CRON_SECRET'), expect.objectContaining({ level: 'error' }))
  })

  it.each([['unset (local server, tests)', undefined], ['preview', 'preview'], ['development', 'development']])(
    'outside the production deployment (VERCEL_ENV %s) → polls, but never sends a Sentry Crons check-in',
    async (_label, value) => {
      if (value === undefined) delete process.env.VERCEL_ENV
      else process.env.VERCEL_ENV = value

      const res = await call(`Bearer ${SECRET}`)

      expect(res.status).toBe(200)
      expect(mockPoll).toHaveBeenCalledTimes(1)
      expect(Sentry.withMonitor).not.toHaveBeenCalled()
    },
  )

  it('polling error → generic 500, reported, secret never logged', async () => {
    mockPoll.mockRejectedValue(new Error('db down'))
    const res = await call(`Bearer ${SECRET}`)
    expect(res.status).toBe(500)
    expect(await res.json()).toEqual({ error: 'polling_failed' })
    expect(Sentry.captureException).toHaveBeenCalledTimes(1)
    nothingLeaked()
  })

  it('compares the secret in constant time (no plain string equality on it)', () => {
    const source = readFileSync(resolve(__dirname, '../poll-payments/route.ts'), 'utf8')
    expect(source).toMatch(/timingSafeEqual/)
    expect(source).not.toMatch(/===\s*(secret|expected|process\.env\.CRON_SECRET)/)
  })
})
