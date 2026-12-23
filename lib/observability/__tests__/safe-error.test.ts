import { describe, it, expect } from 'vitest'
import { safeError } from '../safe-error'

describe('safeError — what reaches Sentry from an unknown error (audit of 22 Dec)', () => {
  it('a database error: code kept, the failing row (details, hint) dropped', () => {
    const pg = { message: 'new row for relation "customers" violates check constraint "customers_email_check"', code: '23514', details: 'Failing row contains (x, guard@example.test, 0166000000).', hint: null }
    const err = safeError(pg)
    expect(err).toBeInstanceOf(Error)
    expect(err.message).toBe('new row for relation "customers" violates check constraint "customers_email_check" (23514)')
    expect(JSON.stringify(err) + err.message + String(err.stack)).not.toMatch(/guard@example|0166000000|Failing row/)
  })

  it('e-mails and long numbers in a message are masked; the error name is kept', () => {
    const err = safeError(Object.assign(new TypeError('call failed for guard@example.test on +2290166000000 and 0166000000'), { phone: '0166000000' }))
    expect(err.name).toBe('TypeError')
    expect(err.message).toBe('call failed for [e-mail] on [numéro] and [numéro]')
    expect(Object.keys(err)).toEqual([])
  })

  it('keeps short ids (FedaPay transaction ids have 9 digits)', () => {
    expect(safeError(new Error('FedaPay GET /transactions/115073220 failed: HTTP 500')).message).toBe('FedaPay GET /transactions/115073220 failed: HTTP 500')
  })

  it('IP addresses and gateway keys are masked too', () => {
    expect(safeError(new Error('refused from 10.77.66.55 with sk_live_abc123 and pk_sandbox_x_y')).message).toBe('refused from [ip] with [clé] and [clé]')
  })

  it('a non-error value', () => {
    expect(safeError('boom 0166000000').message).toBe('boom [numéro]')
  })
})
