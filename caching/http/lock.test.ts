import { Second } from '@caffeinejs/std/duration'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { turn } from './latch.testkit.js'
import { acquireLock, lockKey, releaseLock, type HTTPCacheLease, type HTTPCacheLock } from './lock.js'
import { ErrCacheStoreTimeout } from './store_signal.js'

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
      releaseLock({
        release() {
          throw err
        },
      }),
    ).rejects.toBe(err)
  })

  it('is a rejection for an attempt', async () => {
    const err = new Error('attempt threw')
    const lock: HTTPCacheLock = {
      acquire() {
        throw err
      },
    }

    await expect(acquireLock(lock, 'k', new AbortController().signal, 1 * Second, () => {})).rejects.toBe(err)
  })
})

describe('an attempt given up on', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  // A lock whose one attempt the test answers, through `grant`, when it likes.
  function slowLock(release: () => Promise<void>) {
    let grant!: (lease: HTTPCacheLease) => void
    const lock: HTTPCacheLock = {
      acquire: () => new Promise(resolve => (grant = resolve)),
    }
    const releases = { count: 0 }
    const lease: HTTPCacheLease = {
      release: () => {
        releases.count++
        return release()
      },
    }
    const errors: unknown[] = []

    return {
      lock,
      lease,
      releases,
      errors,
      onReleaseError: (error: unknown) => errors.push(error),
      grant: (value: HTTPCacheLease) => grant(value),
    }
  }

  it('gives back a lease granted after the timeout', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const { lock, lease, releases, errors, onReleaseError, grant } = slowLock(() => Promise.resolve())

    const attempt = acquireLock(lock, 'k', new AbortController().signal, 1 * Second, onReleaseError)
    const refused = expect(attempt).rejects.toBeInstanceOf(ErrCacheStoreTimeout)
    await vi.advanceTimersByTimeAsync(1 * Second)
    await refused
    grant(lease)
    await turn()

    expect(releases.count).toBe(1)
    expect(errors).toEqual([])
  })

  it('gives back a lease granted after the request ended', async () => {
    const { lock, lease, releases, onReleaseError, grant } = slowLock(() => Promise.resolve())
    const controller = new AbortController()

    const attempt = acquireLock(lock, 'k', controller.signal, 1 * Second, onReleaseError)
    const reason = new Error('client left')
    controller.abort(reason)
    await expect(attempt).rejects.toBe(reason)
    grant(lease)
    await turn()

    expect(releases.count).toBe(1)
  })

  it('tells of a late release that fails', async () => {
    const err = new Error('release failed')
    const { lock, lease, errors, onReleaseError, grant } = slowLock(() => Promise.reject(err))
    const controller = new AbortController()

    const attempt = acquireLock(lock, 'k', controller.signal, 1 * Second, onReleaseError)
    const reason = new Error('client left')
    controller.abort(reason)
    await expect(attempt).rejects.toBe(reason)
    grant(lease)
    await turn()

    expect(errors).toHaveLength(1)
    expect(errors[0]).toBe(err)
  })

  it('keeps a lease that arrives in time', async () => {
    const { lock, lease, releases, onReleaseError, grant } = slowLock(() => Promise.resolve())

    const attempt = acquireLock(lock, 'k', new AbortController().signal, 1 * Second, onReleaseError)
    grant(lease)
    await expect(attempt).resolves.toBe(lease)
    await turn()

    expect(releases.count).toBe(0)
  })
})
