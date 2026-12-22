import type { init } from '@sentry/nextjs'

type DataCollection = NonNullable<NonNullable<Parameters<typeof init>[0]>['dataCollection']>

/**
 * What Sentry may collect: NOTHING personal (audit of 22 Dec). With Sentry
 * v10, setting `dataCollection` — even to `{}` — switches to its "collect
 * everything" defaults: IP address, cookies, headers, HTTP bodies (webhook
 * payloads with metadata.paid_customer, the direct capture body with the
 * phone and the payment token), URL query params, database query values and
 * stack frame variables. Every switch is turned off here, and the three
 * Sentry configs (server, edge, browser) all use this object.
 */
export const SENTRY_DATA_COLLECTION = {
  userInfo: false,
  cookies: false,
  httpHeaders: { request: false, response: false },
  httpBodies: [],
  urlQueryParams: false,
  graphQL: { document: false, variables: false },
  genAI: { inputs: false, outputs: false },
  databaseQueryData: false,
  stackFrameVariables: false,
} satisfies DataCollection
