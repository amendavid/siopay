// This file configures the initialization of Sentry on the client.
// The added config here will be used whenever a users loads a page in their browser.
// https://docs.sentry.io/platforms/javascript/guides/nextjs/

import * as Sentry from "@sentry/nextjs";
import { SENTRY_DATA_COLLECTION } from "@/lib/observability/sentry-data-collection";
import { sentryTracesSampler } from "@/lib/observability/sentry-traces";

Sentry.init({
  dsn: process.env.NEXT_PUBLIC_SENTRY_DSN,

  // 0.1 for pages and routes, never the polling cron (decision of 23 Dec): see the sampler.
  tracesSampler: sentryTracesSampler,

  // Nothing personal is ever collected (audit of 22 Dec): see the constant.
  dataCollection: SENTRY_DATA_COLLECTION,
});

export const onRouterTransitionStart = Sentry.captureRouterTransitionStart;
