import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, it, expect } from 'vitest'
import { SENTRY_DATA_COLLECTION } from '../sentry-data-collection'

const root = resolve(__dirname, '../../..')

describe('Sentry collects NO personal data (audit of 22 Dec)', () => {
  // `dataCollection: {}` switches Sentry v10 to its "collect everything"
  // defaults (IP, cookies, headers, HTTP bodies — webhook payloads, the capture
  // body with the phone and the token —, database query values, stack frame
  // variables). Everything is turned off explicitly.
  it('every collection switch is off', () => {
    expect(SENTRY_DATA_COLLECTION).toEqual({
      userInfo: false,
      cookies: false,
      httpHeaders: { request: false, response: false },
      httpBodies: [],
      urlQueryParams: false,
      graphQL: { document: false, variables: false },
      genAI: { inputs: false, outputs: false },
      databaseQueryData: false,
      stackFrameVariables: false,
    })
  })

  it.each(['sentry.server.config.ts', 'sentry.edge.config.ts', 'instrumentation-client.ts'])('%s uses it, and never an inline dataCollection or sendDefaultPii', (file) => {
    const source = readFileSync(resolve(root, file), 'utf8')
    expect(source).toContain('dataCollection: SENTRY_DATA_COLLECTION')
    expect(source).not.toMatch(/dataCollection:\s*\{/)
    expect(source).not.toMatch(/sendDefaultPii\s*:\s*true/)
  })
})
