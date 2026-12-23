/**
 * Basic in-memory rate limiter.
 * One Map entry per key; entries expire after their window.
 * Replaced by @upstash/ratelimit in S17.
 */

interface Entry {
  count: number
  resetAt: number
}

const store = new Map<string, Entry>()

export interface RateLimitOptions {
  /** Duration of the sliding window in milliseconds. */
  windowMs: number
  /** Maximum number of requests allowed within the window. */
  max: number
}

/**
 * Returns true if the request is within the limit, false if it should be
 * rejected. Increments the counter as a side effect.
 */
export function checkRateLimit(key: string, options: RateLimitOptions): boolean {
  const now = Date.now()
  const entry = store.get(key)

  if (!entry || now >= entry.resetAt) {
    store.set(key, { count: 1, resetAt: now + options.windowMs })
    return true
  }

  if (entry.count >= options.max) return false

  entry.count++
  return true
}

/**
 * Same window, but every call is counted — also those over the limit — so the
 * caller can report how many were turned away and alert once per window
 * (count === max + 1). Used by the webhook route, which never answers 429.
 */
export function consumeRateLimit(key: string, options: RateLimitOptions): { allowed: boolean; count: number } {
  const now = Date.now()
  const entry = store.get(key)
  if (!entry || now >= entry.resetAt) {
    store.set(key, { count: 1, resetAt: now + options.windowMs })
    return { allowed: true, count: 1 }
  }
  entry.count++
  return { allowed: entry.count <= options.max, count: entry.count }
}
