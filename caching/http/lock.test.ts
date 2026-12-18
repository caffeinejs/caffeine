import { Millisecond, Second } from '@caffeinejs/std/duration'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { lockKey, pauseFor, releaseLock, tryLock, type HTTPCacheLock } from './lock.js'

describe('lockKey', () => {
  it('hides the store key', () => {
    const key = lockKey('GET /p?token=s3cret')

    // Pinned: replicas that hash differently lock different keys for the same miss.
    expect(key).toBe('http-cache:mPsld4nde2AB_TOhM9dk5TG3Nxa5LWKbfAC9gC1JLig')
    expect(key).not.toContain('s3cret')
    expect(lockKey('GET /p?token=s3cret')).toBe(key)
    expect(lockKey('GET /p?token=other')).not.toBe(key)
  })
})

describe('a lock that throws at once', () => {
  it('is a rejection for a release', async () => {
    const err = new Error('release threw')

    await expect(
      releaseLock(
        {
          release() {
            throw err
          },
        },
        undefined,
      ),
    ).rejects.toBe(err)
  })

  it('is a rejection for an attempt', async () => {
    const err = new Error('attempt threw')
    const lock: HTTPCacheLock = {
      tryAcquire() {
        throw err
      },
    }

    await expect(tryLock(lock, 'k', 1 * Second, new AbortController().signal, undefined)).rejects.toBe(err)
  })
})

describe('pauseFor', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  // 50 ms, and up to half again at random, so the replicas waiting on one holder do not ask on the same tick.
  it.each([
    { random: 0, pause: 50 * Millisecond },
    { random: 0.5, pause: 62.5 * Millisecond },
  ])('wakes after $pause ms when the jitter draws $random', async ({ random, pause }) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    vi.spyOn(Math, 'random').mockReturnValue(random)
    let ended = false

    const paused = pauseFor(new AbortController().signal).then(elapsed => {
      ended = true
      return elapsed
    })
    await vi.advanceTimersByTimeAsync(pause - 1 * Millisecond)
    expect(ended).toBe(false)
    await vi.advanceTimersByTimeAsync(1 * Millisecond)

    expect(await paused).toBe(true)
  })

  it('ends at its timer and leaves nothing behind', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const signal = new AbortController().signal
    const removed = vi.spyOn(signal, 'removeEventListener')

    const paused = pauseFor(signal)
    await vi.advanceTimersByTimeAsync(75 * Millisecond)

    expect(await paused).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
    expect(removed).toHaveBeenCalledWith('abort', expect.any(Function))
  })

  it('ends at an abort, at once, and leaves nothing behind', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const controller = new AbortController()
    const removed = vi.spyOn(controller.signal, 'removeEventListener')

    const paused = pauseFor(controller.signal)
    await vi.advanceTimersByTimeAsync(1 * Millisecond)
    controller.abort()

    expect(await paused).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
    expect(removed).toHaveBeenCalledWith('abort', expect.any(Function))
  })

  it('does not start for a signal already aborted', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    expect(await pauseFor(AbortSignal.abort())).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
  })
})
