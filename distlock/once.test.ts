import { createApplication } from '@caffeinejs/application'
import { newNoopLogger } from '@caffeinejs/application/logger'
import { CaffeineIoC } from '@caffeinejs/di'
import { Minute, Second, type Duration } from '@caffeinejs/std/duration'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { DistLockBackend, LockLease } from './backend.js'
import { MemoryLockBackend } from './backend/memory/index.js'
import { CaffeineDistLock, DistLock } from './distlock.js'
import { ErrDistLockConfiguration } from './errors.js'
import { DEFAULT_DIST_LOCK_OPTIONS } from './options.js'
import { DistributedLock } from './plugin.js'

/**
 * Counts renewals and takes 50ms answering them, so an action that ends while one is on the wire — the
 * case a cleared timer cannot reach — is reproducible.
 */
class SlowRenewalBackend implements DistLockBackend {
  extensions = 0
  settled = 0

  readonly #inner = new MemoryLockBackend()

  tryAcquire(key: string, ttl: Duration): Promise<LockLease | undefined> {
    return this.#inner.tryAcquire(key, ttl)
  }

  async extend(lease: LockLease, ttl: Duration): Promise<number | undefined> {
    this.extensions += 1
    await sleep(50)

    const next = await this.#inner.extend(lease, ttl)
    this.settled += 1

    return next
  }

  release(lease: LockLease): Promise<boolean> {
    return this.#inner.release(lease)
  }
}

const opened: Array<() => Promise<unknown>> = []

afterEach(async () => {
  vi.useRealTimers()

  for (const close of opened.splice(0)) {
    await close()
  }
})

async function newLock(backend: DistLockBackend = new MemoryLockBackend()): Promise<DistLock> {
  const app = createApplication({ container: new CaffeineIoC({ decorators: false }) }).install(
    DistributedLock(d => d.backend(backend)),
  )

  await app.bootstrap()
  opened.push(() => app.close())

  return app.container.get(DistLock)
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function gate(): { wait: Promise<void>; open: () => void } {
  let open!: () => void
  const wait = new Promise<void>(resolve => {
    open = resolve
  })

  return { wait, open }
}

describe('once', () => {
  // The loser must not be made to wait on the winner: it learns it lost while the winner is still working.
  it('hands the action to one caller and turns the other away immediately', async () => {
    const lock = await newLock()
    const started = gate()
    const finish = gate()

    const winner = lock.once(
      'nightly-report',
      async () => {
        started.open()
        await finish.wait
        return 'report'
      },
      { ttl: 1 * Minute },
    )

    await started.wait
    const loser = await lock.once('nightly-report', () => 'never', { ttl: 1 * Minute })

    expect(loser.executed).toBe(false)
    expect(loser.result).toBeUndefined()

    finish.open()
    await expect(winner).resolves.toEqual({ executed: true, result: 'report' })
  })

  // The window is the point of `once`: the key is *not* given back when the action succeeds, so a caller that
  // arrives afterwards is turned away just like a concurrent one. Adding a release to the success path breaks
  // this and nothing else.
  it('keeps turning callers away after the action already finished, until the window closes', async () => {
    const lock = await newLock()

    await expect(lock.once('nightly-report', () => 'first', { ttl: 1 * Minute })).resolves.toEqual({
      executed: true,
      result: 'first',
    })

    await expect(lock.once('nightly-report', () => 'second', { ttl: 1 * Minute })).resolves.toEqual({ executed: false })
  })

  it('runs again once the window has closed', async () => {
    const lock = await newLock()

    await lock.once('nightly-report', () => 'first', { ttl: 20 })
    await sleep(40)

    await expect(lock.once('nightly-report', () => 'second', { ttl: 20 })).resolves.toEqual({
      executed: true,
      result: 'second',
    })
  })

  // A window closed by a failure would keep every replica out of work that never actually happened.
  it('gives the key back when the action throws, so another caller may retry inside the window', async () => {
    const lock = await newLock()
    const boom = new Error('boom')

    await expect(lock.once('nightly-report', () => Promise.reject(boom), { ttl: 1 * Minute })).rejects.toBe(boom)

    await expect(lock.once('nightly-report', () => 'retried', { ttl: 1 * Minute })).resolves.toEqual({
      executed: true,
      result: 'retried',
    })
  })

  it('keeps the window shut after a failure when the caller asked it to', async () => {
    const lock = await newLock()
    const boom = new Error('boom')

    await expect(
      lock.once('nightly-report', () => Promise.reject(boom), { ttl: 1 * Minute, releaseOnError: false }),
    ).rejects.toBe(boom)

    await expect(lock.once('nightly-report', () => 'retried', { ttl: 1 * Minute })).resolves.toEqual({
      executed: false,
    })
  })

  // Without renewal an action outliving its window reopens it underneath itself, and a second replica starts
  // the same work while the first is still doing it. These two cases are why `renew` exists.
  it('reopens the window under an action that outlives it when renewal is off', async () => {
    const lock = await newLock()

    await lock.once('nightly-report', () => sleep(90), { ttl: 40 })

    await expect(lock.once('nightly-report', () => 'second', { ttl: 40 })).resolves.toEqual({
      executed: true,
      result: 'second',
    })
  })

  it('holds the window across an action that outlives it when renewal is on', async () => {
    const lock = await newLock()
    // The action takes 90ms of the fake clock that renewals and the backend's expiry run on, so none can run late.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })

    await lock.once('nightly-report', () => vi.advanceTimersByTimeAsync(90), { ttl: 40, renew: true })

    await expect(lock.once('nightly-report', () => 'second', { ttl: 40 })).resolves.toEqual({ executed: false })
  })

  // Renewal exists to hold the window open while the action runs, and it has to stop when the action is done
  // or the window never closes and the job never runs again. Stopping cannot be a cleared timer alone: the
  // action here ends while a renewal is already on the wire, and that renewal is the one that would arm the
  // next timer.
  it('stops renewing when the action ends mid-renewal, so the window still closes', async () => {
    const backend = new SlowRenewalBackend()
    const lock = await newLock(backend)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })

    // Renews at a third of the lease, so a renewal leaves at 100ms and answers 50ms later; the action ends
    // at 120ms, between the two.
    await lock.once('nightly-report', () => vi.advanceTimersByTimeAsync(120), { ttl: 300, renew: true })

    // Precondition: the window was renewed, and that renewal is still unanswered. Without it this passes for
    // the wrong reason.
    expect(backend.extensions).toBe(1)
    expect(backend.settled).toBe(0)

    const renewed = backend.extensions
    await vi.advanceTimersByTimeAsync(400)

    expect(backend.extensions).toBe(renewed)
    await expect(lock.once('nightly-report', () => 'second', { ttl: 300 })).resolves.toEqual({
      executed: true,
      result: 'second',
    })
  })

  // Accepted, a window of 0 answers that another caller has the work, so the action never runs anywhere.
  it.each([0, -1 * Second, Number.NaN, Infinity])('refuses a window of %s and does not run the action', async ttl => {
    const lock = await newLock()
    const published = vi.fn()
    lock.events.on('once', published)
    lock.events.on('acquire', published)
    const action = vi.fn()

    await expect(lock.once('nightly-report', action, { ttl })).rejects.toBeInstanceOf(ErrDistLockConfiguration)

    expect(action).not.toHaveBeenCalled()
    expect(published).not.toHaveBeenCalled()
  })

  it('refuses a window of 0 when its signal already aborted', async () => {
    const lock = await newLock()
    const signal = AbortSignal.abort(new Error('gone'))

    const asked = lock.once('nightly-report', () => undefined, { ttl: 0, signal })

    await expect(asked).rejects.toBeInstanceOf(ErrDistLockConfiguration)
  })

  it('refuses a configured window of 0 when the service is built without the builder', async () => {
    const lock = new CaffeineDistLock(
      new MemoryLockBackend(),
      { ...DEFAULT_DIST_LOCK_OPTIONS, ttl: 0 },
      newNoopLogger(),
    )
    opened.push(() => lock.onDestroy())
    const action = vi.fn()

    await expect(lock.once('nightly-report', action)).rejects.toBeInstanceOf(ErrDistLockConfiguration)

    expect(action).not.toHaveBeenCalled()
  })

  // Two applications, one shared backend: the cross-replica claim reduced to a single process.
  it('runs the action on exactly one of two applications sharing a backend', async () => {
    const backend = new MemoryLockBackend()
    const one = await newLock(backend)
    const two = await newLock(backend)

    const results = await Promise.all([
      one.once('migrate', () => 'one', { ttl: 1 * Minute }),
      two.once('migrate', () => 'two', { ttl: 1 * Minute }),
    ])

    expect(results.filter(r => r.executed)).toHaveLength(1)
  })
})
