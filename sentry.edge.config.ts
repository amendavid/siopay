// This file configures the initialization of Sentry for edge features (middleware, edge routes, and so on).
// The config you add here will be used whenever one of the edge features is loaded.
// Note that this config is unrelated to the Vercel Edge Runtime and is also required when running locally.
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
