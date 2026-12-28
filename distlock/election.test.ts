import { AsyncLocalStorage } from 'node:async_hooks'

import { createApplication } from '@caffeinejs/application'
import { CaffeineIoC, Scopes, type OnBootstrap, type OnDestroy } from '@caffeinejs/di'
import { Day, Millisecond, Minute, Second, type Duration } from '@caffeinejs/std/duration'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { DistLockBackend } from './backend.js'
import { FaultyBackend, StalledBackend, track } from './backend.testkit.js'
import { MemoryLockBackend } from './backend/memory/index.js'
import type { LockClock } from './clock.js'
import {
  CaffeineDistLock,
  IDistLock,
  type AcquireOptions,
  type DistLock,
  type Lock,
  type OnceOptions,
  type OnceResult,
} from './distlock.js'
import type { Election, LeadOptions } from './election.js'
import { ErrDistLockConfiguration, ErrLockLost } from './errors.js'
import { RecordingLogger } from './log.testkit.js'
import type { LockEvents } from './observability/events.js'
import { DEFAULT_DIST_LOCK_OPTIONS } from './options.js'
import { DistributedLock } from './plugin.js'
import { ManualClock } from './testing/index.js'

const KEY = 'reports:hourly'
// Not the package's default, so a service that ignored its own `ttl` shows.
const TTL = 45 * Second
const BEAT = 15 * Second

/**
 * One replica's view of a shared {@link ManualClock}: it counts the timers this replica has waiting and those that asked
 * to keep the process alive, and can read a later time than the timers were fired for, as a process whose event loop was
 * blocked does.
 */
class TimerClock implements LockClock {
  offset: Duration = 0
  refs = 0

  readonly #base: ManualClock
  readonly #waiting = new Set<number>()

  constructor(base: ManualClock) {
    this.#base = base
  }

  get pending(): number {
    return this.#waiting.size
  }

  now(): number {
    return this.#base.now() + this.offset
  }

  setTimeout(callback: () => void, delay: Duration, options?: { ref?: boolean }): number {
    if (options?.ref === true) {
      this.refs += 1
    }

    const id = this.#base.setTimeout(() => {
      this.#waiting.delete(id)
      callback()
    }, delay)
    this.#waiting.add(id)

    return id
  }

  clearTimeout(handle: unknown): void {
    this.#waiting.delete(handle as number)
    this.#base.clearTimeout(handle)
  }
}

const opened: Array<() => Promise<unknown>> = []

afterEach(async () => {
  vi.useRealTimers()

  for (const close of opened.splice(0)) {
    await close()
  }
})

function newReplica(backend: DistLockBackend, base: ManualClock) {
  const clock = new TimerClock(base)
  const log = new RecordingLogger()
  const locks = new CaffeineDistLock(backend, { ...DEFAULT_DIST_LOCK_OPTIONS, ttl: TTL, clock }, log)
  const refused = vi.fn()
  locks.events.on('acquire', ctx => {
    if (ctx.outcome === 'held') {
      refused()
    }
  })
  opened.push(() => locks.onDestroy())

  return { clock, log, locks, refused }
}

/** A clock, the backend the replicas share on it, and what makes one more replica. */
function newFleet() {
  const clock = new ManualClock(0)
  const backend = new MemoryLockBackend({ clock })

  return { clock, backend, join: () => newReplica(backend, clock) }
}

/** Whether another holder can take the key now. It gives the key back at once. */
async function isFree(backend: DistLockBackend): Promise<boolean> {
  const lease = await backend.tryAcquire(KEY, TTL)
  if (lease === undefined) {
    return false
  }

  await backend.release(lease)

  return true
}

/** A callback that fails the first time it is called, and only then. */
function failingOnce(how: 'throws' | 'rejects', error: Error) {
  const callback = vi.fn<(lock: Lock) => unknown>()

  return how === 'throws'
    ? callback.mockImplementationOnce(() => {
        throw error
      })
    : callback.mockImplementationOnce(() => Promise.reject(error))
}

function gate(): { reached: Promise<void>; pass(): Promise<void>; open(): void } {
  const reached = Promise.withResolvers<void>()
  const held = Promise.withResolvers<void>()

  return {
    reached: reached.promise,
    pass: () => {
      reached.resolve()

      return held.promise
    },
    open: held.resolve,
  }
}

describe('lead', () => {
  it('leads at once when the key is free, and hands onAcquired the lock it exposes', async () => {
    const { clock, join } = newFleet()
    const onAcquired = vi.fn()

    const election = join().locks.lead(KEY, { onAcquired })
    await clock.advance(0)

    expect(onAcquired).toHaveBeenCalledTimes(1)
    expect(onAcquired.mock.calls[0][0]).toBe(election.lock)
    expect(election.lock).toMatchObject({ key: KEY, fencingToken: 1 })
  })

  it('has one leader among the replicas', async () => {
    const { clock, join } = newFleet()
    const onAcquired = vi.fn()

    const leader = join().locks.lead(KEY)
    await clock.advance(0)
    const follower = join().locks.lead(KEY, { onAcquired })
    await clock.advance(5 * Minute)

    expect(leader.lock?.lost).toBe(false)
    expect(follower.lock).toBeUndefined()
    expect(onAcquired).not.toHaveBeenCalled()
  })

  it('keeps the lease past its ttl while it leads', async () => {
    const { clock, join } = newFleet()
    const onLost = vi.fn()

    const election = join().locks.lead(KEY, { onLost })
    await clock.advance(0)
    const lock = election.lock
    expect(lock?.lost).toBe(false)
    await clock.advance(5 * Minute)

    expect(election.lock).toBe(lock)
    expect(onLost).not.toHaveBeenCalled()
  })

  it('never asks the clock to keep the process alive, whether it leads or follows', async () => {
    const { clock, join } = newFleet()
    const leader = join()
    const follower = join()

    const election = leader.locks.lead(KEY)
    await clock.advance(0)
    follower.locks.lead(KEY)
    await clock.advance(1 * Minute)

    expect(election.lock?.lost).toBe(false)
    expect(follower.refused).toHaveBeenCalledTimes(5)
    expect(leader.clock.refs).toBe(0)
    expect(follower.clock.refs).toBe(0)
  })

  // The worst case: the follower's attempt lands just before the lease of a leader that died runs out.
  it('is replaced within ttl plus a third of it once it stops renewing', async () => {
    const { clock, backend, join } = newFleet()
    const stopped = new ManualClock(0)

    const dead = newReplica(backend, stopped).locks.lead(KEY)
    await stopped.advance(0)
    const token = dead.lock!.fencingToken

    await clock.advance(BEAT - 1 * Millisecond)
    const follower = join().locks.lead(KEY)
    await clock.advance(TTL - 1 * Millisecond)
    expect(clock.now()).toBe(TTL + BEAT - 2)
    expect(follower.lock).toBeUndefined()

    await clock.advance(1 * Millisecond)
    expect(follower.lock!.fencingToken).toBeGreaterThan(token)
  })

  it('calls onLost with the lock when the backend refuses a renewal, and leads again a third of the ttl later', async () => {
    const clock = new ManualClock(0)
    const backend = new FaultyBackend()
    const onLost = vi.fn()

    const election = newReplica(backend, clock).locks.lead(KEY, { onLost })
    await clock.advance(0)
    const first = election.lock!
    backend.stolen = true
    await clock.advance(BEAT)

    expect(onLost.mock.calls).toEqual([[first]])
    expect(onLost.mock.calls[0][0]).toBe(first)
    expect(first.signal.reason).toBeInstanceOf(ErrLockLost)
    expect(election.lock).toBeUndefined()

    // The backend runs on the real clock, so nothing but this frees the key.
    backend.stolen = false
    await backend.release(first)
    await clock.advance(BEAT - 1 * Millisecond)
    expect(election.lock).toBeUndefined()
    await clock.advance(1 * Millisecond)

    expect(election.lock?.leaseID).toBeGreaterThan(first.leaseID)
  })

  // A job started on a dead lease runs beside the next leader's.
  it('exposes no lock once the lease ran out, before the timer noticed', async () => {
    const { clock, join } = newFleet()
    const replica = join()

    const election = replica.locks.lead(KEY)
    await clock.advance(0)
    const lock = election.lock!
    replica.clock.offset = TTL

    expect(election.lock).toBeUndefined()
    expect(lock.signal.aborted).toBe(false)
  })

  it('tries again a third of the ttl after the backend failed', async () => {
    const clock = new ManualClock(0)
    const backend = new FaultyBackend()
    backend.failAcquire = true
    const tryAcquire = vi.spyOn(backend, 'tryAcquire')
    const replica = newReplica(backend, clock)

    const election = replica.locks.lead(KEY)
    await clock.advance(BEAT - 1 * Millisecond)
    expect(tryAcquire).toHaveBeenCalledTimes(1)
    expect(replica.log.at('warn').map(record => record.fields.operation)).toEqual(['acquire'])
    expect(election.lock).toBeUndefined()

    backend.failAcquire = false
    await clock.advance(1 * Millisecond)

    expect(tryAcquire).toHaveBeenCalledTimes(2)
    expect(election.lock?.lost).toBe(false)
  })

  it('steps down when the holder releases the lock, and tries again', async () => {
    const { clock, backend, join } = newFleet()
    const onLost = vi.fn()

    const election = join().locks.lead(KEY, { onLost })
    await clock.advance(0)
    const first = election.lock!
    await first.release()

    expect(onLost).toHaveBeenCalledTimes(1)
    expect(election.lock).toBeUndefined()
    expect(await isFree(backend)).toBe(true)

    await clock.advance(BEAT)
    expect(election.lock?.leaseID).toBeGreaterThan(first.leaseID)
  })

  it('does not lead on a lock whose lease ran out before it was told', async () => {
    const { clock, join } = newFleet()
    const replica = join()
    const acquired = vi.fn(() => {
      replica.clock.offset = TTL
    })
    const onAcquired = vi.fn()
    replica.locks.events.on('acquire', acquired)

    replica.locks.lead(KEY, { onAcquired })
    await clock.advance(0)

    expect(acquired).toHaveBeenCalledTimes(1)
    expect(onAcquired).not.toHaveBeenCalled()
  })

  it('refuses an empty key', () => {
    const { join } = newFleet()

    let thrown: unknown
    try {
      join().locks.lead('')
    } catch (error) {
      thrown = error
    }

    expect(thrown).toBeInstanceOf(ErrDistLockConfiguration)
    expect(thrown).toMatchObject({ code: 'ERR_DIST_LOCK_CONFIGURATION' })
  })

  // Accepted, the election asks the backend in a loop, and what each attempt fails with is swallowed.
  it.each([0, -1 * Second, Number.NaN, Infinity])('refuses a ttl of %s, and asks the backend for nothing', ttl => {
    const { backend, join } = newFleet()
    const tryAcquire = vi.spyOn(backend, 'tryAcquire')

    expect(() => join().locks.lead(KEY, { ttl })).toThrow(ErrDistLockConfiguration)
    expect(tryAcquire).not.toHaveBeenCalled()
  })

  it('refuses a configured ttl of 0 when the service is built without the builder', () => {
    const { clock, backend } = newFleet()
    const options = { ...DEFAULT_DIST_LOCK_OPTIONS, ttl: 0, clock }
    const locks = new CaffeineDistLock(backend, options, new RecordingLogger())
    opened.push(() => locks.onDestroy())

    expect(() => locks.lead(KEY)).toThrow(ErrDistLockConfiguration)
  })

  it('leads on its own ttl whatever the configured durations', async () => {
    const { clock, backend } = newFleet()
    const options = { ...DEFAULT_DIST_LOCK_OPTIONS, ttl: 0, wait: -1 * Millisecond, retryDelay: Number.NaN, clock }
    const locks = new CaffeineDistLock(backend, options, new RecordingLogger())
    opened.push(() => locks.onDestroy())

    const election = locks.lead(KEY, { ttl: TTL })
    await clock.advance(0)

    expect(election.lock?.key).toBe(KEY)
  })

  it('refuses a ttl of 0 once the service is disposed', async () => {
    const { locks } = newFleet().join()
    await locks.onDestroy()

    expect(() => locks.lead(KEY, { ttl: 0 })).toThrow(ErrDistLockConfiguration)
  })

  it.each([
    { name: 'the ttl of the service when it sets none', options: {}, ttl: TTL },
    { name: 'its own ttl when it sets one', options: { ttl: 2 * Minute }, ttl: 2 * Minute },
  ])('takes the key for $name', async ({ options, ttl }) => {
    const { clock, backend, join } = newFleet()
    const tryAcquire = vi.spyOn(backend, 'tryAcquire')

    join().locks.lead(KEY, options)
    await clock.advance(0)

    expect(tryAcquire.mock.calls.map(call => call[1])).toEqual([ttl])
  })

  it('tries at the pace of its own ttl, not of the ttl of the service', async () => {
    const { clock, join } = newFleet()

    const leader = join().locks.lead(KEY)
    await clock.advance(0)
    const follower = join().locks.lead(KEY, { ttl: 6 * Second })
    await clock.advance(0)
    await leader.stop()
    await clock.advance(2 * Second - 1 * Millisecond)
    expect(follower.lock).toBeUndefined()
    await clock.advance(1 * Millisecond)

    expect(follower.lock?.lost).toBe(false)
  })

  // A runtime fires a timer longer than it can wait at once, which would ask the backend in a loop.
  it('does not ask again at once when a third of its ttl is longer than a timer can wait', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const backend = new MemoryLockBackend()
    const join = () => {
      const locks = new CaffeineDistLock(backend, DEFAULT_DIST_LOCK_OPTIONS, new RecordingLogger())
      opened.push(() => locks.onDestroy())

      return locks
    }

    join().lead(KEY, { ttl: 90 * Day })
    await vi.advanceTimersByTimeAsync(0)
    const tryAcquire = vi.spyOn(backend, 'tryAcquire')
    join().lead(KEY, { ttl: 90 * Day })
    await vi.advanceTimersByTimeAsync(1 * Minute)

    expect(tryAcquire).toHaveBeenCalledTimes(1)
  })

  it('names each attempt after the async context lead was called in, and tries again after a name function that throws', async () => {
    const clock = new ManualClock(0)
    const jobs = new AsyncLocalStorage<string>()
    const seen: Array<string | undefined> = []
    const backend = new MemoryLockBackend({
      clock,
      holderName: () => {
        seen.push(jobs.getStore())
        if (seen.length === 1) {
          throw new Error('boom')
        }
        return jobs.getStore() ?? ''
      },
    })
    const { locks } = newReplica(backend, clock)

    const election = jobs.run('hourly', () => locks.lead(KEY))
    await clock.advance(0)
    expect(election.lock).toBeUndefined()
    await clock.advance(BEAT)

    expect(seen).toEqual(['hourly', 'hourly'])
    expect(election.lock?.holderID.startsWith('hourly:')).toBe(true)
  })

  it('warns about a second election for a key, and runs both', async () => {
    const { clock, join } = newFleet()
    const replica = join()

    const first = replica.locks.lead(KEY)
    await clock.advance(0)
    const lock = first.lock
    const second = replica.locks.lead(KEY)

    expect(replica.log.at('warn').map(record => record.fields)).toEqual([{ key: KEY }])

    await clock.advance(BEAT)
    expect(first.lock).toBe(lock)
    expect(second.lock).toBeUndefined()

    await first.stop()
    await clock.advance(BEAT)
    expect(second.lock?.lost).toBe(false)
  })

  it('does not warn about another key, nor once the earlier election was stopped', async () => {
    const { clock, join } = newFleet()
    const replica = join()
    const first = replica.locks.lead(KEY)
    await clock.advance(0)

    void first.stop()
    replica.locks.lead(KEY)
    replica.locks.lead('stock:feed')

    expect(replica.log.at('warn')).toEqual([])
  })

  // Stopping the second election leaves the first one running: the next call still competes with it.
  it('warns as long as one election for the key was not stopped, whether it leads or not', async () => {
    const { clock, join } = newFleet()
    join().locks.lead(KEY)
    await clock.advance(0)
    const replica = join()
    const warnings = () => replica.log.at('warn').length

    replica.locks.lead(KEY)
    await clock.advance(0)
    const second = replica.locks.lead(KEY)
    expect(warnings()).toBe(1)
    await second.stop()
    replica.locks.lead(KEY)

    expect(warnings()).toBe(2)
  })
})

describe('lead callbacks', () => {
  it('publishes each leadership event before the callback runs', async () => {
    const { clock, join } = newFleet()
    const replica = join()
    const order: string[] = []
    replica.locks.events.on('leadershipAcquired', () => order.push('leadershipAcquired'))
    replica.locks.events.on('leadershipLost', () => order.push('leadershipLost'))

    const election = replica.locks.lead(KEY, {
      onAcquired: () => order.push('onAcquired'),
      onLost: () => order.push('onLost'),
    })
    await clock.advance(0)
    await election.stop()

    expect(order).toEqual(['leadershipAcquired', 'onAcquired', 'leadershipLost', 'onLost'])
  })

  it.each(['throws', 'rejects'] as const)(
    'steps down when onAcquired %s, so that another replica can lead',
    async how => {
      const { clock, backend, join } = newFleet()
      const replica = join()
      const error = new Error('cannot connect')
      const onLost = vi.fn()

      const election = replica.locks.lead(KEY, { onAcquired: failingOnce(how, error), onLost })
      await clock.advance(0)

      expect(election.lock).toBeUndefined()
      expect(onLost).toHaveBeenCalledTimes(1)
      expect(await isFree(backend)).toBe(true)
      expect(replica.log.at('warn')).toHaveLength(1)
      expect(replica.log.at('warn')[0].fields.err).toBe(error)

      await clock.advance(BEAT)
      expect(election.lock?.lost).toBe(false)
    },
  )

  it.each(['throws', 'rejects'] as const)('keeps taking part when onLost %s', async how => {
    const { clock, join } = newFleet()
    const replica = join()
    const error = new Error('cannot disconnect')

    const election = replica.locks.lead(KEY, { onLost: failingOnce(how, error) })
    await clock.advance(0)
    await election.lock!.release()
    await clock.advance(0)

    expect(replica.log.at('warn')).toHaveLength(1)
    expect(replica.log.at('warn')[0].fields.err).toBe(error)

    await clock.advance(BEAT)
    expect(election.lock?.lost).toBe(false)
  })

  it('leads again, and stops, while the callbacks still run', async () => {
    const { clock, join } = newFleet()
    const never = () => new Promise(() => undefined)
    const onAcquired = vi.fn(never)

    const election = join().locks.lead(KEY, { onAcquired, onLost: never })
    await clock.advance(0)
    await election.lock!.release()
    await clock.advance(BEAT)
    expect(onAcquired).toHaveBeenCalledTimes(2)
    expect(election.lock?.lost).toBe(false)

    const stopped = track(election.stop())
    await clock.advance(0)
    expect(stopped).toEqual({ settled: true })
  })

  it('keeps leading when the onAcquired of an earlier leadership fails late', async () => {
    const { clock, join } = newFleet()
    const replica = join()
    const error = new Error('cannot connect')
    const connecting = Promise.withResolvers<void>()
    const onAcquired = vi.fn<(lock: Lock) => unknown>().mockImplementationOnce(() => connecting.promise)

    const election = replica.locks.lead(KEY, { onAcquired })
    await clock.advance(0)
    await election.lock!.release()
    await clock.advance(BEAT)
    const second = election.lock!
    connecting.reject(error)
    await clock.advance(0)

    expect(replica.log.at('warn')).toHaveLength(1)
    expect(replica.log.at('warn')[0].fields.err).toBe(error)
    expect(second.lost).toBe(false)
    expect(election.lock).toBe(second)
  })
})

describe('Election.stop', () => {
  it('gives the key up and never leads again', async () => {
    const { clock, backend, join } = newFleet()
    const replica = join()
    const onAcquired = vi.fn()
    const onLost = vi.fn()

    const election = replica.locks.lead(KEY, { onAcquired, onLost })
    await clock.advance(0)
    expect(await isFree(backend)).toBe(false)
    await election.stop()

    expect(await isFree(backend)).toBe(true)
    expect(election.lock).toBeUndefined()
    expect(replica.clock.pending).toBe(0)

    await election.stop()
    expect(onAcquired).toHaveBeenCalledTimes(1)
    expect(onLost).toHaveBeenCalledTimes(1)
  })

  it('leaves the leader alone when a follower stops', async () => {
    const { clock, join } = newFleet()
    const follower = join()

    const leading = join().locks.lead(KEY)
    await clock.advance(0)
    const lock = leading.lock
    const following = follower.locks.lead(KEY)
    await clock.advance(0)
    expect(follower.refused).toHaveBeenCalledTimes(1)
    expect(follower.clock.pending).toBe(1)

    await following.stop()

    expect(follower.clock.pending).toBe(0)
    expect(lock?.lost).toBe(false)
    expect(leading.lock).toBe(lock)
  })

  it('waits for the answer to an attempt under way, and leaves the key free', async () => {
    const clock = new ManualClock(0)
    const backend = new StalledBackend()
    backend.stalled.add('acquire')
    const onAcquired = vi.fn()

    const reached = backend.nextCall('acquire')
    const election = newReplica(backend, clock).locks.lead(KEY, { onAcquired })
    await reached
    const stopped = track(election.stop())
    await clock.advance(0)
    expect(stopped.settled).toBe(false)

    backend.stalled.delete('acquire')
    backend.answer('acquire')
    await clock.advance(0)

    expect(stopped).toEqual({ settled: true })
    expect(onAcquired).not.toHaveBeenCalled()
    expect(await isFree(backend)).toBe(true)
  })

  it.each([
    {
      name: 'an earlier stop() sent',
      release: (election: Election) => void election.stop(),
      onAcquired: () => undefined,
    },
    {
      name: 'a failed onAcquired sent',
      release: () => undefined,
      onAcquired: () => {
        throw new Error('cannot connect')
      },
    },
  ])('waits for the release $name', async ({ release, onAcquired }) => {
    const clock = new ManualClock(0)
    const backend = new StalledBackend()
    backend.stalled.add('release')

    const reached = backend.nextCall('release')
    const election = newReplica(backend, clock).locks.lead(KEY, { onAcquired })
    await clock.advance(0)
    release(election)
    await reached
    const stopped = track(election.stop())
    await clock.advance(0)
    expect(stopped.settled).toBe(false)

    backend.stalled.delete('release')
    backend.answer('release')
    await clock.advance(0)

    expect(stopped).toEqual({ settled: true })
  })

  // An `onAcquired` that returns its work fails as the signal aborts, while the release is on the wire.
  it('waits for its release when onAcquired fails because of it', async () => {
    const clock = new ManualClock(0)
    const backend = new StalledBackend()
    const onAcquired = (lock: Lock) =>
      new Promise((_, reject) =>
        lock.signal.addEventListener('abort', () => reject(lock.signal.reason), { once: true }),
      )

    const election = newReplica(backend, clock).locks.lead(KEY, { onAcquired })
    await clock.advance(0)
    backend.stalled.add('release')
    const stopped = track(election.stop())
    await clock.advance(0)
    expect(backend.sent.release).toBe(1)
    expect(stopped.settled).toBe(false)

    backend.stalled.delete('release')
    backend.answer('release')
    await clock.advance(0)

    expect(stopped).toEqual({ settled: true })
    expect(backend.sent.release).toBe(1)
  })

  it('does not wait for the release the holder of the lock sent', async () => {
    const clock = new ManualClock(0)
    const backend = new StalledBackend()

    const election = newReplica(backend, clock).locks.lead(KEY)
    await clock.advance(0)
    backend.stalled.add('release')
    const released = track(election.lock!.release())
    const stopped = track(election.stop())
    await clock.advance(0)
    expect(released.settled).toBe(false)
    expect(stopped).toEqual({ settled: true })

    backend.stalled.delete('release')
    backend.answer('release')
    await clock.advance(0)
    expect(released.settled).toBe(true)
  })

  it('does not lead when stopped between the grant and the callback', async () => {
    const { clock, backend, join } = newFleet()
    const { locks } = join()
    const onAcquired = vi.fn()
    const acquired = vi.fn(() => void election.stop())
    locks.events.on('acquire', acquired)

    const election = locks.lead(KEY, { onAcquired })
    await clock.advance(0)

    expect(acquired).toHaveBeenCalledTimes(1)
    expect(onAcquired).not.toHaveBeenCalled()
    expect(await isFree(backend)).toBe(true)
  })

  it('resolves when the release fails, and leaves the failure in the log', async () => {
    const clock = new ManualClock(0)
    const backend = new FaultyBackend()
    const replica = newReplica(backend, clock)

    const election = replica.locks.lead(KEY)
    await clock.advance(0)
    backend.failRelease = true
    await expect(election.stop()).resolves.toBeUndefined()

    expect(replica.log.at('warn').map(record => record.fields.operation)).toEqual(['release'])
  })
})

describe('lead at disposal', () => {
  it('gives the key up and stops trying', async () => {
    const { clock, backend, join } = newFleet()
    const replica = join()
    const onLost = vi.fn()

    replica.locks.lead(KEY, { onLost })
    await clock.advance(0)
    expect(await isFree(backend)).toBe(false)
    await replica.locks.onDestroy()

    expect(await isFree(backend)).toBe(true)
    expect(onLost).toHaveBeenCalledTimes(1)
    expect(replica.clock.pending).toBe(0)
  })

  it('stops a follower from trying', async () => {
    const { clock, join } = newFleet()
    const follower = join()

    join().locks.lead(KEY)
    await clock.advance(0)
    follower.locks.lead(KEY)
    await clock.advance(0)
    expect(follower.refused).toHaveBeenCalledTimes(1)
    expect(follower.clock.pending).toBe(1)
    await follower.locks.onDestroy()

    expect(follower.clock.pending).toBe(0)
  })

  it('never leads on a disposed service', async () => {
    const { clock, join } = newFleet()
    const replica = join()
    await replica.locks.onDestroy()

    const election = replica.locks.lead(KEY)
    await clock.advance(0)

    expect(election.lock).toBeUndefined()
    expect(replica.clock.pending).toBe(0)
  })
})

describe('lead while an application closes', () => {
  /** An application whose only component takes part in the election, and holds its own destruction at a gate. */
  async function runApp(
    backend: DistLockBackend,
    base: ManualClock,
    name = 'default',
    wrap: (instance: unknown) => unknown = instance => instance,
  ) {
    const clock = new TimerClock(base)
    const onAcquired = vi.fn()
    const destroying = gate()

    class Feed implements OnBootstrap, OnDestroy {
      election: Election | undefined

      constructor(private readonly locks: DistLock) {}

      onBootstrap(): void {
        this.election = this.locks.lead(KEY, { onAcquired })
      }

      onDestroy(): Promise<void> {
        return destroying.pass()
      }
    }

    const container = new CaffeineIoC({ decorators: false })
    container.postProcessors.add({
      beforeInit: (_ctx, instance) => wrap(instance),
      afterInit: (_ctx, instance) => instance,
    })
    container.bind(Feed, t => t.toSelf([IDistLock(name)]).lifetime(Scopes.SINGLETON))
    const app = createApplication({ container, logger: false }).install(
      DistributedLock(name, d => d.backend(backend).ttl(TTL).clock(clock)),
    )
    opened.push(() => {
      destroying.open()

      return app.close()
    })
    await app.run()

    return { app, clock, onAcquired, destroying, feed: app.container.get(Feed) }
  }

  // Otherwise a replica that shuts down can become the leader for a component that is already gone.
  it.each(['default', 'reports'])(
    'stops a follower of the service "%s" before its component is destroyed',
    async name => {
      const { clock, backend, join } = newFleet()
      const leader = join()
      leader.locks.lead(KEY)
      await clock.advance(0)
      const { app, clock: timers, onAcquired, destroying } = await runApp(backend, clock, name)
      await clock.advance(0)
      expect(timers.pending).toBe(1)

      const closing = app.close()
      await destroying.reached
      await leader.locks.onDestroy()
      await clock.advance(5 * Minute)

      expect(onAcquired).not.toHaveBeenCalled()
      expect(await isFree(backend)).toBe(true)
      destroying.open()
      await closing
    },
  )

  it('stops a follower when a post-processor wraps the lock service', async () => {
    const { clock, backend, join } = newFleet()
    const leader = join()
    leader.locks.lead(KEY)
    await clock.advance(0)
    const elections: string[] = []

    // What an application writes to count the elections it takes part in.
    class CountedLocks implements DistLock, OnDestroy {
      constructor(private readonly locks: CaffeineDistLock) {}

      get events(): LockEvents {
        return this.locks.events
      }

      tryAcquire(key: string, options?: AcquireOptions): Promise<Lock | undefined> {
        return this.locks.tryAcquire(key, options)
      }

      acquire(key: string, options?: AcquireOptions): Promise<Lock> {
        return this.locks.acquire(key, options)
      }

      withLock<T>(key: string, fn: (lock: Lock) => T | Promise<T>, options?: AcquireOptions): Promise<T> {
        return this.locks.withLock(key, fn, options)
      }

      once<T>(key: string, fn: (lock: Lock) => T | Promise<T>, options?: OnceOptions): Promise<OnceResult<T>> {
        return this.locks.once(key, fn, options)
      }

      lead(key: string, options?: LeadOptions): Election {
        elections.push(key)

        return this.locks.lead(key, options)
      }

      onDestroy(): Promise<void> {
        return this.locks.onDestroy()
      }
    }

    const wrap = (instance: unknown): unknown =>
      instance instanceof CaffeineDistLock ? new CountedLocks(instance) : instance
    const { app, clock: timers, onAcquired, destroying } = await runApp(backend, clock, 'default', wrap)
    await clock.advance(0)
    expect(elections).toEqual([KEY])
    expect(timers.pending).toBe(1)

    const closing = app.close()
    await destroying.reached
    await leader.locks.onDestroy()
    await clock.advance(5 * Minute)

    expect(onAcquired).not.toHaveBeenCalled()
    destroying.open()
    await closing
  })

  it('does not lead on an attempt under way when the features stop', async () => {
    const clock = new ManualClock(0)
    const backend = new StalledBackend()
    backend.stalled.add('acquire')
    const reached = backend.nextCall('acquire')
    const { app, onAcquired, destroying } = await runApp(backend, clock)
    await reached

    const closing = app.close()
    await destroying.reached
    backend.stalled.delete('acquire')
    backend.answer('acquire')
    await clock.advance(0)

    expect(onAcquired).not.toHaveBeenCalled()
    expect(await isFree(backend)).toBe(true)
    destroying.open()
    await closing
  })

  // What lets a component wait for its run in `onDestroy` with the lease still renewed.
  it('keeps the key of a leader until the lock service closes', async () => {
    const { clock, backend } = newFleet()
    const { app, destroying, feed } = await runApp(backend, clock)
    await clock.advance(0)
    const lock = feed.election!.lock!

    const closing = app.close()
    await destroying.reached
    await clock.advance(5 * Minute)

    expect(lock.signal.aborted).toBe(false)
    expect(await isFree(backend)).toBe(false)
    destroying.open()
    await closing

    expect(await isFree(backend)).toBe(true)
  })

  it('does not lead again when a leader loses its lock while components are destroyed', async () => {
    const { clock, backend } = newFleet()
    const { app, onAcquired, destroying, feed } = await runApp(backend, clock)
    await clock.advance(0)

    const closing = app.close()
    await destroying.reached
    await feed.election!.lock!.release()
    await clock.advance(5 * Minute)

    expect(onAcquired).toHaveBeenCalledTimes(1)
    expect(await isFree(backend)).toBe(true)
    destroying.open()
    await closing
  })
})
