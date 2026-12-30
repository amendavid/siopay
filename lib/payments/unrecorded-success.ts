/**
 * Attempts whose success is PROVEN by an authenticated GET but not written yet
 * (decision of 30 Dec): while an attempt is here, nothing on this instance may
 * expire it. Added as soon as the proof is held, removed once it is written.
 * In memory: another instance does not see it, and does its own GET.
 */
const unrecorded = new Set<string>()

export const SUCCESS_NOT_RECORDED = 'SuccessNotRecorded'

/** A proven payment could not be written: the pass ends here, polling or a webhook tries again. */
export class SuccessNotRecordedError extends Error {
  name = SUCCESS_NOT_RECORDED
  constructor() {
    super('A payment proven by the gateway could not be recorded')
  }
}

export const holdUnrecordedSuccess = (transactionId: string): void => void unrecorded.add(transactionId)
export const releaseUnrecordedSuccess = (transactionId: string): void => void unrecorded.delete(transactionId)
export const isSuccessUnrecorded = (transactionId: string): boolean => unrecorded.has(transactionId)
export const unrecordedSuccesses = (): string[] => [...unrecorded]
