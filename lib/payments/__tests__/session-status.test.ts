import { describe, it, expect, vi, beforeEach } from 'vitest'
import { markSessionSucceeded } from '../session-status'

// DB mock: select().eq().single() for reads, update().eq().eq().select() for CAS.
// session-state-machine is NOT mocked — real transition rules apply.
const mockSingle = vi.fn()
const mockUpdateSelect = vi.fn()
const mockUpdate = vi.fn(() => ({ eq: vi.fn(() => ({ eq: vi.fn(() => ({ select: mockUpdateSelect })) })) }))
vi.mock('@/lib/db/client', () => ({
  createServerClient: vi.fn(() => ({
    from: vi.fn(() => ({
      select: vi.fn(() => ({ eq: vi.fn(() => ({ single: mockSingle })) })),
      update: mockUpdate,
    })),
  })),
}))

beforeEach(() => {
  vi.clearAllMocks()
})

function currentStatus(...statuses: string[]) {
  for (const status of statuses) mockSingle.mockResolvedValueOnce({ data: { status }, error: null })
}

describe('markSessionSucceeded', () => {
  it('ouverte → reussie', async () => {
    currentStatus('ouverte')
    mockUpdateSelect.mockResolvedValue({ data: [{ id: 's' }], error: null })
    expect(await markSessionSucceeded('s')).toEqual({ status: 'reussie', alreadySucceeded: false })
    expect(mockUpdate).toHaveBeenCalledWith({ status: 'reussie' })
  })

  it.each(['expiree', 'abandonnee'])('%s → reussie (late payment)', async (status) => {
    currentStatus(status)
    mockUpdateSelect.mockResolvedValue({ data: [{ id: 's' }], error: null })
    expect(await markSessionSucceeded('s')).toEqual({ status: 'reussie', alreadySucceeded: false })
  })

  it('already reussie → no second write, flagged as already succeeded (the caller reports the double payment)', async () => {
    currentStatus('reussie')
    expect(await markSessionSucceeded('s')).toEqual({ status: 'reussie', alreadySucceeded: true })
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it('CAS miss → re-reads and retries with the event for the new status', async () => {
    currentStatus('ouverte', 'expiree')
    mockUpdateSelect
      .mockResolvedValueOnce({ data: [], error: null })
      .mockResolvedValueOnce({ data: [{ id: 's' }], error: null })
    expect(await markSessionSucceeded('s')).toEqual({ status: 'reussie', alreadySucceeded: false })
    expect(mockUpdateSelect).toHaveBeenCalledTimes(2)
  })

  it('CAS misses twice → throws, never silent', async () => {
    currentStatus('ouverte', 'ouverte')
    mockUpdateSelect.mockResolvedValue({ data: [], error: null })
    await expect(markSessionSucceeded('s')).rejects.toThrow()
  })
})
