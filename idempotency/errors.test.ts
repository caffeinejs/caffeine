import { describe, expect, it } from 'vitest'

import { ErrIdempotencyLeaseLost, ErrIdempotencyOutcomeUnavailable, ErrIdempotentOperationFailed } from './errors.js'

// A key whose first call may have had its effect: advice to run it again under a new key can charge twice.
describe('recovery advice', () => {
  const errors = [
    new ErrIdempotencyOutcomeUnavailable(),
    new ErrIdempotentOperationFailed({ name: 'Error', message: 'declined' }),
    new ErrIdempotencyLeaseLost(),
  ]

  it.each(errors.map(error => [error.name, error] as const))(
    '%s tells the caller to look up what the operation did before running it again',
    (_name, error) => {
      expect(error.message).toContain('Look up what the operation did by its key before')
      expect(error.message).not.toContain('Send a new idempotency key to run the operation again')
    },
  )

  // Thrown at the expiry fence too, where the lease is still held: the message must be true there.
  it('says the call no longer holds an open lease, true at every place it is thrown', () => {
    expect(new ErrIdempotencyLeaseLost().message.split('\n')[0]).toBe(
      'Cannot complete the operation: this call no longer holds an open lease on its idempotency key',
    )
  })

  it('keeps each code', () => {
    expect(errors.map(error => error.code)).toEqual([
      'ERR_IDEMPOTENCY_OUTCOME_UNAVAILABLE',
      'ERR_IDEMPOTENT_OPERATION_FAILED',
      'ERR_IDEMPOTENCY_LEASE_LOST',
    ])
  })

  // Raising the limit stores later outcomes; it cannot bring back the one already completed without it.
  it('does not offer maxOutcomeSize as a way to recover an outcome already lost', () => {
    expect(new ErrIdempotencyOutcomeUnavailable().message).not.toContain('maxOutcomeSize')
  })
})
