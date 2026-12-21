import { MAX_TIMER_DELAY, Millisecond, Minute, Second } from '@caffeinejs/std/duration'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { buildClassifier, delayFor, sleep } from './error_handling.js'

type Outcome = { state: 'pending' } | { state: 'resolved' } | { state: 'rejected'; reason: unknown }

// Tracks how a promise settled, so a test can read it after a flush instead of awaiting something that may never end.
function track(promise: Promise<unknown>): { readonly outcome: Outcome } {
  const tracked: { outcome: Outcome } = { outcome: { state: 'pending' } }
  promise.then(
    () => {
      tracked.outcome = { state: 'resolved' }
    },
    (reason: unknown) => {
      tracked.outcome = { state: 'rejected', reason }
    },
  )
  return tracked
}

// Runs every pending microtask chain; `setImmediate` is never faked in this file.
function flush(): Promise<void> {
  return new Promise(resolve => setImmediate(resolve))
}

class ErrBad extends Error {
  override name = 'ErrBad'
}
class ErrTransient extends Error {
  override name = 'ErrTransient'
}

describe('delayFor', () => {
  it('returns a constant delay for fixed backoff', () => {
    const backoff = { type: 'fixed', delay: 250 } as const
    expect(delayFor(backoff, 1)).toBe(250)
    expect(delayFor(backoff, 5)).toBe(250)
  })

  it('doubles (capped) for exponential backoff', () => {
    const backoff = { type: 'exponential', delay: 100, multiplier: 2, max: 500 } as const
    expect(delayFor(backoff, 1)).toBe(100)
    expect(delayFor(backoff, 2)).toBe(200)
    expect(delayFor(backoff, 3)).toBe(400)
    expect(delayFor(backoff, 4)).toBe(500) // capped
  })

  it('is zero without a backoff', () => {
    expect(delayFor(undefined, 3)).toBe(0)
  })

  it('caps an exponential delay with no max at the timer limit', () => {
    expect(delayFor({ type: 'exponential', delay: 1 * Second }, 40)).toBe(MAX_TIMER_DELAY)
  })

  it('keeps a zero exponential delay at zero however many attempts', () => {
    expect(delayFor({ type: 'exponential', delay: 0 }, 1025)).toBe(0)
  })
})

describe('sleep', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('resolves after its delay', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const slept = track(sleep(1 * Second))

    await vi.advanceTimersByTimeAsync(999)
    expect(slept.outcome).toEqual({ state: 'pending' })

    await vi.advanceTimersByTimeAsync(1)
    expect(slept.outcome).toEqual({ state: 'resolved' })
  })

  it('waits whole milliseconds', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const slept = track(sleep(1.5 * Millisecond))

    await vi.advanceTimersByTimeAsync(1)
    expect(slept.outcome).toEqual({ state: 'pending' })

    await vi.advanceTimersByTimeAsync(1)
    expect(slept.outcome).toEqual({ state: 'resolved' })
  })

  it("rejects with the signal's reason when aborted mid-wait, so a stop never waits out a backoff", async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const controller = new AbortController()
    const reason = new Error('stopping')
    const slept = track(sleep(1 * Minute, controller.signal))

    controller.abort(reason)
    await flush()

    expect(slept.outcome).toEqual({ state: 'rejected', reason })
  })

  it('rejects at once when the signal is already aborted', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const controller = new AbortController()
    const reason = new Error('stopped')
    controller.abort(reason)

    const slept = track(sleep(1 * Minute, controller.signal))
    await flush()

    expect(slept.outcome).toEqual({ state: 'rejected', reason })
  })
})

describe('buildClassifier', () => {
  it('retries everything by default', () => {
    const classify = buildClassifier({})
    expect(classify(new ErrBad(), 1)).toBe(true)
  })

  it('never retries notRetryable exceptions', () => {
    const classify = buildClassifier({ notRetryable: [ErrBad] })
    expect(classify(new ErrBad(), 1)).toBe(false)
    expect(classify(new ErrTransient(), 1)).toBe(true)
  })

  it('retries only the allowlist when given', () => {
    const classify = buildClassifier({ retryable: [ErrTransient] })
    expect(classify(new ErrTransient(), 1)).toBe(true)
    expect(classify(new ErrBad(), 1)).toBe(false)
  })

  it('matches an error by an abstract class it extends, in either list', () => {
    abstract class ErrDomain extends Error {}
    class ErrOrder extends ErrDomain {}

    expect(buildClassifier({ notRetryable: [ErrDomain] })(new ErrOrder(), 1)).toBe(false)
    const allowed = buildClassifier({ retryable: [ErrDomain] })
    expect(allowed(new ErrOrder(), 1)).toBe(true)
    expect(allowed(new ErrBad(), 1)).toBe(false)
  })

  it('honours a custom classifier over the lists', () => {
    const classify = buildClassifier({ notRetryable: [ErrTransient], classifier: () => true })
    expect(classify(new ErrTransient(), 1)).toBe(true)
  })
})
