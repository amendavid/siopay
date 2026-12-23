import { describe, it, expect } from 'vitest'
import { classifyCaptureError } from '../capture-outcome'
import { FedaPayApiError } from '../gateways/fedapay'

// A clear refusal means the request was NOT sent to the phone: a new attempt
// can be offered at once. Anything else may have reached the phone: the
// buyer is told to check it, and polling settles the attempt.
describe('classifyCaptureError', () => {
  it.each([400, 401, 403, 404, 409, 422, 429])('HTTP %i from the gateway → rejected (the request was refused, nothing sent)', (status) => {
    expect(classifyCaptureError(new FedaPayApiError('x', status, ['phone_number']))).toBe('rejected')
  })

  it('a gateway-neutral error carrying a 4xx status is classified the same way (reusable by FeexPay)', () => {
    expect(classifyCaptureError(Object.assign(new Error('x'), { status: 422 }))).toBe('rejected')
  })

  it.each([500, 502, 503, 504])('HTTP %i → uncertain (the gateway may have sent the request before failing)', (status) => {
    expect(classifyCaptureError(new FedaPayApiError('x', status))).toBe('uncertain')
  })

  it('an error marked notSent (refused locally, nothing reached the gateway) → rejected, whatever its status', () => {
    expect(classifyCaptureError(Object.assign(new Error('invalid mode'), { notSent: true }))).toBe('rejected')
    expect(classifyCaptureError(Object.assign(new Error('x'), { notSent: false }))).toBe('uncertain')
  })

  it('HTTP 408 request timeout → uncertain', () => {
    expect(classifyCaptureError(new FedaPayApiError('x', 408))).toBe('uncertain')
  })

  it.each([
    ['timeout (AbortSignal.timeout)', new DOMException('The operation was aborted due to timeout', 'TimeoutError')],
    ['abort', new DOMException('aborted', 'AbortError')],
    ['network failure', new TypeError('fetch failed')],
    ['unreadable response', new SyntaxError('Unexpected token < in JSON')],
    ['error without any status', new Error('boom')],
    ['not even an Error', 'boom'],
    ['null', null],
  ])('%s → uncertain', (_label, err) => {
    expect(classifyCaptureError(err)).toBe('uncertain')
  })
})
