const EMAIL = /[^\s@()<>"']+@[^\s@()<>"']+\.[a-z]{2,}/gi
// Phone numbers: 10+ digits, or an international number. FedaPay transaction
// ids (9 digits) and our UUIDs are kept: they are what a human needs.
const PHONE = /\+\d{8,}|\d{10,}/g
const IPV4 = /\b\d{1,3}(?:\.\d{1,3}){3}\b/g
// Gateway keys (FedaPay pk_/sk_, FeexPay fp_ and webhook secrets) and anything shaped like them.
const KEY = /\b(?:[ps]k_[A-Za-z0-9]+_|fp_|fxp_whsec_)[A-Za-z0-9_-]+/g
const MAX_MESSAGE = 300

/** E-mails, phone numbers, IP addresses and keys masked in a free text (gateway or error message). */
export function maskPersonalData(text: string): string {
  return text.replace(EMAIL, '[e-mail]').replace(KEY, '[clé]').replace(IPV4, '[ip]').replace(PHONE, '[numéro]')
}

/**
 * The only form in which an error of unknown origin reaches Sentry (audit of
 * 22 Dec): its name, its message with e-mails and phone numbers masked, and a
 * database error code — never its own properties. A PostgREST error carries
 * `details` such as "Failing row contains (…)", i.e. the e-mail and phone of
 * the row: dropped.
 */
export function safeError(err: unknown): Error {
  const name = err instanceof Error ? err.name : 'NonErrorThrown'
  const raw =
    err instanceof Error
      ? err.message
      : err && typeof err === 'object' && 'message' in err
        ? String((err as { message: unknown }).message)
        : String(err)
  const code = err && typeof err === 'object' && 'code' in err && typeof err.code === 'string' && /^[A-Z0-9_]{1,10}$/.test(err.code) ? err.code : null
  const message = maskPersonalData(raw).slice(0, MAX_MESSAGE)

  const safe = new Error(code ? `${message} (${code})` : message)
  Object.defineProperty(safe, 'name', { value: name, enumerable: false, configurable: true, writable: true })
  // Same frames as the original (where it was thrown), with the masked message.
  if (err instanceof Error && err.stack) safe.stack = [`${name}: ${safe.message}`, ...err.stack.split('\n').slice(1)].join('\n')
  return safe
}
