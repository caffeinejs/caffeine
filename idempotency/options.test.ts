import { Hour } from '@caffeinejs/std/duration'
import { describe, expect, it } from 'vitest'

import { DEFAULT_IDEMPOTENCY_OPTIONS, MAX_TIMER_DELAY, resolveIdempotencyOptions } from './options.js'

describe('DEFAULT_IDEMPOTENCY_OPTIONS', () => {
  // Shared by every service in the process: a change from one importer would reach every service built after it.
  it('cannot be changed, so a service built later keeps the defaults', () => {
    const write = (): void => {
      ;(DEFAULT_IDEMPOTENCY_OPTIONS as { ttl: number }).ttl = 1
    }

    expect(write).toThrow(TypeError)
    expect(resolveIdempotencyOptions({}, DEFAULT_IDEMPOTENCY_OPTIONS).ttl).toBe(24 * Hour)
  })
})

describe('resolveIdempotencyOptions', () => {
  // Node fires a timer set beyond its range after 1 ms: a lease, a hold or a store call would end at once.
  it.each(['lockTTL', 'maxLockHold', 'storeTimeout'] as const)('refuses a %s longer than a timer can wait', name => {
    const partial =
      name === 'storeTimeout'
        ? { storeTimeout: MAX_TIMER_DELAY + 1, lockTTL: MAX_TIMER_DELAY }
        : { [name]: MAX_TIMER_DELAY + 1 }

    expect(() => resolveIdempotencyOptions(partial, DEFAULT_IDEMPOTENCY_OPTIONS)).toThrow(
      expect.objectContaining({ code: 'ERR_IDEMPOTENCY_CONFIGURATION' }),
    )
  })

  it('accepts a maxLockHold of exactly the longest timer', () => {
    expect(resolveIdempotencyOptions({ maxLockHold: MAX_TIMER_DELAY }, DEFAULT_IDEMPOTENCY_OPTIONS).maxLockHold).toBe(
      MAX_TIMER_DELAY,
    )
  })
})
