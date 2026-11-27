import { Millisecond, Second } from '@caffeinejs/std/duration'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { MAX_TIMER_DELAY } from '../timeout/timeout.js'
import { exponential, type ExponentialOptions } from './backoff.js'
import { ErrFetchyInvalidRetryOptions } from './errors.js'

afterEach(() => {
  vi.restoreAllMocks()
})

describe('exponential()', () => {
  it('doubles from 500 ms by default, so each retry gives the server longer to recover', () => {
    const backoff = exponential({ jitter: 0 })

    expect([backoff(1), backoff(2), backoff(3)]).toEqual([500, 1000, 2000])
  })

  it('never waits past maxDelay', () => {
    expect(exponential({ jitter: 0 })(20)).toBe(30 * Second)
  })

  it('spreads each delay by half of it either way by default', () => {
    const backoff = exponential()
    const random = vi.spyOn(Math, 'random')

    random.mockReturnValue(0)
    expect(backoff(1)).toBe(250)

    random.mockReturnValue(0.5)
    expect(backoff(1)).toBe(500)
    expect(backoff(2)).toBe(1000)
  })

  // Jitter is what keeps clients that failed together from retrying together; how much of it is the caller's choice.
  it('takes the jitter factor it is given', () => {
    const backoff = exponential({ jitter: 0.2 })
    const random = vi.spyOn(Math, 'random')

    random.mockReturnValue(0)
    expect(backoff(1)).toBe(400)

    random.mockReturnValue(0.999)
    expect(backoff(1)).toBeCloseTo(599.8, 6)
    expect(backoff(1)).toBeLessThan(600)
  })

  it('waits exactly with jitter 0, whatever the random source returns', () => {
    const backoff = exponential({ jitter: 0 })
    const random = vi.spyOn(Math, 'random')

    for (const value of [0, 0.5, 0.999]) {
      random.mockReturnValue(value)
      expect([backoff(1), backoff(2)]).toEqual([500, 1000])
    }
  })

  it('gives a constant delay with jitter when the multiplier is 1', () => {
    const backoff = exponential({ initialDelay: 1 * Second, multiplier: 1, jitter: 0.25 })
    const random = vi.spyOn(Math, 'random')

    random.mockReturnValue(0)
    expect([backoff(1), backoff(5)]).toEqual([750, 750])

    random.mockReturnValue(0.999)
    expect(backoff(1)).toBeCloseTo(1249.5, 6)
    expect(backoff(5)).toBeCloseTo(1249.5, 6)
  })

  it('keeps a capped delay spread below the cap instead of collapsing onto it', () => {
    const backoff = exponential({ maxDelay: 1 * Second })
    vi.spyOn(Math, 'random').mockReturnValue(0)

    expect(backoff(10)).toBe(500 * Millisecond)
  })

  it('waits nothing when the initial delay is 0', () => {
    expect(exponential({ initialDelay: 0 })(50)).toBe(0)
  })

  it.each<[string, ExponentialOptions]>([
    ['initialDelay', { initialDelay: -1 }],
    ['initialDelay', { initialDelay: Number.NaN }],
    ['initialDelay', { initialDelay: Number.POSITIVE_INFINITY }],
    ['multiplier', { multiplier: 0.5 }],
    ['multiplier', { multiplier: Number.NaN }],
    ['maxDelay', { maxDelay: -1 }],
    ['maxDelay', { maxDelay: Number.NaN }],
    ['jitter', { jitter: -0.1 }],
    ['jitter', { jitter: 1 }],
    ['jitter', { jitter: Number.NaN }],
    ['initialDelay', { initialDelay: MAX_TIMER_DELAY + 1 }],
    ['maxDelay', { maxDelay: Number.POSITIVE_INFINITY }],
    ['maxDelay', { maxDelay: MAX_TIMER_DELAY + 1 }],
  ])('refuses an out-of-range %s', (option, options) => {
    let error: unknown

    try {
      exponential(options)
    } catch (thrown) {
      error = thrown
    }

    expect(error).toBeInstanceOf(ErrFetchyInvalidRetryOptions)
    expect((error as ErrFetchyInvalidRetryOptions).code).toBe('ERR_FETCHY_INVALID_RETRY_OPTIONS')
    expect((error as Error).message.split('\n')[0]).toContain(`Cannot apply exponential(): ${option} must be`)
  })
})
