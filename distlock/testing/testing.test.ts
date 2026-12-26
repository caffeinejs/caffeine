import { AssertionError } from 'node:assert'

import { Millisecond, Minute, Second, type Duration } from '@caffeinejs/std/duration'
import { describe, expect, it } from 'vitest'

import type { DistLockBackend, LockLease } from '../backend.js'
import { MemoryLockBackend } from '../backend/memory/index.js'
import { distLockBackendContract, ManualClock } from './index.js'

describe('ManualClock', () => {
  it('starts at the time it is given and stays there until advanced', async () => {
    const clock = new ManualClock(0)

    expect(clock.now()).toBe(0)

    await Promise.resolve()

    expect(clock.now()).toBe(0)
  })

  it('fires a timer once the clock reaches its time, and not before', async () => {
    const clock = new ManualClock(0)
    let count = 0
    clock.setTimeout(() => {
      count += 1
    }, 100 * Millisecond)

    await clock.advance(99 * Millisecond)
    expect(count).toBe(0)

    await clock.advance(1 * Millisecond)
    expect(count).toBe(1)
    expect(clock.now()).toBe(100)
  })

  it('fires due timers in the order they fall due, each at its own time', async () => {
    const clock = new ManualClock(0)
    const seen: Array<[string, number]> = []
    clock.setTimeout(() => seen.push(['b', clock.now()]), 30 * Millisecond)
    clock.setTimeout(() => seen.push(['a', clock.now()]), 10 * Millisecond)

    await clock.advance(50 * Millisecond)

    expect(seen).toEqual([
      ['a', 10],
      ['b', 30],
    ])
  })

  it('fires timers due at the same time in the order they were set', async () => {
    const clock = new ManualClock(0)
    const seen: string[] = []
    clock.setTimeout(() => seen.push('a'), 10 * Millisecond)
    clock.setTimeout(() => seen.push('b'), 10 * Millisecond)

    await clock.advance(10 * Millisecond)

    expect(seen).toEqual(['a', 'b'])
  })

  it('fires a timer set during the advance when it falls due within it', async () => {
    const clock = new ManualClock(0)
    const seen: number[] = []
    clock.setTimeout(() => {
      clock.setTimeout(() => seen.push(clock.now()), 10 * Millisecond)
    }, 10 * Millisecond)

    await clock.advance(25 * Millisecond)

    expect(seen).toEqual([20])
  })

  it('fires a timer set by a promise an earlier timer started', async () => {
    const clock = new ManualClock(0)
    const seen: number[] = []
    const second = (): void => {
      seen.push(clock.now())
    }
    clock.setTimeout(() => {
      void Promise.resolve().then(() => clock.setTimeout(second, 10 * Millisecond))
    }, 10 * Millisecond)

    await clock.advance(25 * Millisecond)

    expect(seen).toEqual([20])
  })

  it('lets the promises already started settle before the first timer fires', async () => {
    const clock = new ManualClock(0)
    const seen: boolean[] = []
    let done = false
    void Promise.resolve()
      .then(() => Promise.resolve())
      .then(() => {
        done = true
      })
    clock.setTimeout(() => seen.push(done), 10 * Millisecond)

    await clock.advance(10 * Millisecond)

    expect(seen).toEqual([true])
  })

  it('does not fire a cleared timer', async () => {
    const clock = new ManualClock(0)
    let count = 0
    const handle = clock.setTimeout(() => {
      count += 1
    }, 10 * Millisecond)

    clock.clearTimeout(handle)
    await clock.advance(100 * Millisecond)

    expect(count).toBe(0)
  })

  it('moves to the end of the advance even when no timer falls due', async () => {
    const clock = new ManualClock(0)

    await clock.advance(1 * Second)

    expect(clock.now()).toBe(1000)
  })
})

describe('distLockBackendContract', () => {
  it('fails a backend that grants a held key', async () => {
    const clock = new ManualClock(0)
    const inner = new MemoryLockBackend({ clock })
    const backend: DistLockBackend = {
      tryAcquire: (key: string, ttl: Duration) => new MemoryLockBackend({ clock }).tryAcquire(key, ttl),
      extend: (lease: LockLease, ttl: Duration) => inner.extend(lease, ttl),
      release: (lease: LockLease) => inner.release(lease),
    }
    const cases = distLockBackendContract(() => ({ backend, elapse: d => clock.advance(d) }))

    const held = cases.find(c => c.name === 'refuses a key while its lease is good')!

    await expect(held.run()).rejects.toBeInstanceOf(AssertionError)
  })

  it('fails an extension whose reported deadline lapses before the extended lease', async () => {
    const clock = new ManualClock(0)
    const inner = new MemoryLockBackend({ clock })
    const backend: DistLockBackend = {
      tryAcquire: (key: string, ttl: Duration) => inner.tryAcquire(key, ttl),
      extend: async (lease: LockLease, ttl: Duration) => {
        const extended = await inner.extend(lease, ttl)

        return extended === undefined ? undefined : lease.expiresAt + 1 * Millisecond
      },
      release: (lease: LockLease) => inner.release(lease),
    }
    const cases = distLockBackendContract(() => ({ backend, elapse: d => clock.advance(d) }))

    const extension = cases.find(c => c.name === 'keeps a lease its holder extends past its first deadline')!

    await expect(extension.run()).rejects.toBeInstanceOf(AssertionError)
  })

  it('passes an extension whose reported deadline keeps back a clock-drift budget', async () => {
    const clock = new ManualClock(0)
    const inner = new MemoryLockBackend({ clock })
    // Reports 1% less validity than it grants, as a backend that subtracts its drift budget does.
    const kept = (lease: LockLease, ttl: Duration): LockLease => ({ ...lease, expiresAt: lease.expiresAt - ttl / 100 })
    const backend: DistLockBackend = {
      tryAcquire: async (key: string, ttl: Duration) => {
        const lease = await inner.tryAcquire(key, ttl)
        return lease === undefined ? undefined : kept(lease, ttl)
      },
      extend: async (lease: LockLease, ttl: Duration) => {
        const extended = await inner.extend(lease, ttl)
        return extended === undefined ? undefined : extended - ttl / 100
      },
      release: (lease: LockLease) => inner.release(lease),
    }
    const cases = distLockBackendContract(() => ({ backend, elapse: d => clock.advance(d) }))

    const extension = cases.find(c => c.name === 'keeps a lease its holder extends past its first deadline')!

    await extension.run()
  })

  it('fails a backend that grants a raced key under another key', async () => {
    const clock = new ManualClock(0)
    const inner = new MemoryLockBackend({ clock })
    const backend: DistLockBackend = {
      tryAcquire: async (key: string, ttl: Duration) => {
        const lease = await inner.tryAcquire(key, ttl)
        return lease === undefined ? undefined : { ...lease, key: `${key}:other` }
      },
      extend: (lease: LockLease, ttl: Duration) => inner.extend(lease, ttl),
      release: (lease: LockLease) => inner.release({ ...lease, key: lease.key.slice(0, -':other'.length) }),
    }
    const cases = distLockBackendContract(() => ({ backend, elapse: d => clock.advance(d) }))

    const keys = cases.find(c => c.name === 'grants each of many keys raced at once to exactly one caller')!

    await expect(keys.run()).rejects.toBeInstanceOf(AssertionError)
  })

  it.each([
    ['case', (key: string) => key.toLowerCase()],
    ['a leading space', (key: string) => key.trimStart()],
    ['a trailing space', (key: string) => key.trimEnd()],
    ['Unicode form', (key: string) => key.normalize('NFC')],
    ['the last of 500 characters', (key: string) => key.slice(0, 499)],
  ])('fails a backend that takes two keys that differ only in %s for one', async (_, fold) => {
    const clock = new ManualClock(0)
    const inner = new MemoryLockBackend({ clock })
    const folded = (lease: LockLease): LockLease => ({ ...lease, key: fold(lease.key) })
    const backend: DistLockBackend = {
      tryAcquire: async (key: string, ttl: Duration) => {
        const lease = await inner.tryAcquire(fold(key), ttl)
        return lease === undefined ? undefined : { ...lease, key }
      },
      extend: (lease: LockLease, ttl: Duration) => inner.extend(folded(lease), ttl),
      release: (lease: LockLease) => inner.release(folded(lease)),
    }
    const cases = distLockBackendContract(() => ({ backend, elapse: d => clock.advance(d) }))

    const apart = cases.find(
      c => c.name === 'keeps keys apart that differ only in case, spaces, Unicode form or the last of 500 characters',
    )!

    await expect(apart.run()).rejects.toBeInstanceOf(AssertionError)
  })

  it.each(['tryAcquire', 'extend'] as const)('fails a backend whose %s keeps a ttl in 32 bits', async narrow => {
    const clock = new ManualClock(0)
    const inner = new MemoryLockBackend({ clock })
    const backend: DistLockBackend = {
      tryAcquire: (key: string, ttl: Duration) => inner.tryAcquire(key, narrow === 'tryAcquire' ? ttl | 0 : ttl),
      extend: (lease: LockLease, ttl: Duration) => inner.extend(lease, narrow === 'extend' ? ttl | 0 : ttl),
      release: (lease: LockLease) => inner.release(lease),
    }
    const cases = distLockBackendContract(() => ({ backend, elapse: d => clock.advance(d) }))

    const month = cases.find(c => c.name === 'grants and extends a lease of 30 days')!

    await expect(month.run()).rejects.toBeInstanceOf(AssertionError)
  })

  // Its holder would never learn that the lease ran out.
  it.each(['tryAcquire', 'extend'] as const)(
    'fails a backend whose %s reports a long lease as endless',
    async endless => {
      const clock = new ManualClock(0)
      const inner = new MemoryLockBackend({ clock })
      const reported = (operation: 'tryAcquire' | 'extend', ttl: Duration, expiresAt: number): number =>
        operation === endless && ttl > 2 ** 31 ? Infinity : expiresAt
      const backend: DistLockBackend = {
        tryAcquire: async (key: string, ttl: Duration) => {
          const lease = await inner.tryAcquire(key, ttl)
          return lease === undefined ? undefined : { ...lease, expiresAt: reported('tryAcquire', ttl, lease.expiresAt) }
        },
        extend: async (lease: LockLease, ttl: Duration) => {
          const expiresAt = await inner.extend(lease, ttl)
          return expiresAt === undefined ? undefined : reported('extend', ttl, expiresAt)
        },
        release: (lease: LockLease) => inner.release(lease),
      }
      const cases = distLockBackendContract(() => ({ backend, elapse: d => clock.advance(d) }))

      const month = cases.find(c => c.name === 'grants and extends a lease of 30 days')!

      await expect(month.run()).rejects.toBeInstanceOf(AssertionError)
    },
  )

  it('fails a backend that moves a deadline back when an older extension lands last', async () => {
    const clock = new ManualClock(0)
    const held = new Map<string, number>()
    let token = 0
    const backend: DistLockBackend = {
      tryAcquire: (key: string, ttl: Duration) => {
        if ((held.get(key) ?? -Infinity) > clock.now()) {
          return Promise.resolve(undefined)
        }
        held.set(key, clock.now() + ttl)

        return Promise.resolve({ key, holderID: String(++token), fencingToken: token, expiresAt: clock.now() + ttl })
      },
      extend: (lease: LockLease, ttl: Duration) => {
        const expiresAt = Math.max(lease.expiresAt, clock.now() + ttl)
        held.set(lease.key, expiresAt)

        return Promise.resolve(expiresAt)
      },
      release: (lease: LockLease) => {
        return Promise.resolve(held.delete(lease.key))
      },
    }
    const cases = distLockBackendContract(() => ({ backend, elapse: d => clock.advance(d) }))

    const shorter = cases.find(
      c => c.name === 'does not shorten a lease it is asked to extend for less than it has left',
    )!

    await expect(shorter.run()).rejects.toBeInstanceOf(AssertionError)
  })
})

describe('distLockBackendContract against backends it must pass and fail', () => {
  it('passes a correct backend that keeps every lease for at least a second, given that ttl', async () => {
    for (const c of distLockBackendContract(
      () => {
        const clock = new ManualClock(0)
        const inner = new MemoryLockBackend({ clock })
        const backend: DistLockBackend = {
          tryAcquire: (key: string, ttl: Duration) => inner.tryAcquire(key, Math.max(ttl, 1 * Second)),
          extend: (lease: LockLease, ttl: Duration) => inner.extend(lease, Math.max(ttl, 1 * Second)),
          release: (lease: LockLease) => inner.release(lease),
        }

        return { backend, elapse: d => clock.advance(d) }
      },
      { ttl: 1 * Second },
    )) {
      await c.run()
    }
  })

  it.each([
    [
      'false when it freed the key',
      (inner: MemoryLockBackend) => async (lease: LockLease) => {
        await inner.release(lease)
        return false
      },
    ],
    [
      'true when the key was released already',
      (inner: MemoryLockBackend, clock: ManualClock) => async (lease: LockLease) =>
        (await inner.release(lease)) || clock.now() < lease.expiresAt,
    ],
    [
      'true when the lease ran out',
      (inner: MemoryLockBackend, clock: ManualClock) => async (lease: LockLease) => {
        const freed = await inner.release(lease)
        if (freed) {
          return true
        }

        const taken = (await inner.tryAcquire(lease.key, 1 * Minute)) === undefined
        return !taken && clock.now() >= lease.expiresAt
      },
    ],
    [
      'true when another holder has the key',
      (inner: MemoryLockBackend) => async (lease: LockLease) =>
        (await inner.release(lease)) || (await inner.tryAcquire(lease.key, 1 * Minute)) === undefined,
    ],
  ])('fails a backend that answers a release with %s', async (_, answer) => {
    const clock = new ManualClock(0)
    const inner = new MemoryLockBackend({ clock })
    const backend: DistLockBackend = {
      tryAcquire: (key: string, ttl: Duration) => inner.tryAcquire(key, ttl),
      extend: (lease: LockLease, ttl: Duration) => inner.extend(lease, ttl),
      release: answer(inner, clock),
    }
    const cases = distLockBackendContract(() => ({ backend, elapse: d => clock.advance(d) }))

    const answered = cases.find(c => c.name === 'answers a release with whether it freed the key for this holder')!

    await expect(answered.run()).rejects.toBeInstanceOf(AssertionError)
  })

  it('fails a backend that checks a key and takes it in two steps, when callers race', async () => {
    const clock = new ManualClock(0)
    const held = new Map<string, number>()
    let token = 0
    const backend: DistLockBackend = {
      tryAcquire: async (key: string, ttl: Duration) => {
        const free = (held.get(key) ?? -Infinity) <= clock.now()
        await Promise.resolve()
        if (!free) {
          return undefined
        }
        held.set(key, clock.now() + ttl)

        return { key, holderID: String(++token), fencingToken: token, expiresAt: clock.now() + ttl }
      },
      extend: () => Promise.resolve(undefined),
      release: (lease: LockLease) => {
        return Promise.resolve(held.delete(lease.key))
      },
    }
    const cases = distLockBackendContract(() => ({ backend, elapse: d => clock.advance(d) }))

    const race = cases.find(c => c.name === 'grants a free key to exactly one of many callers at once')!

    await expect(race.run()).rejects.toBeInstanceOf(AssertionError)
  })

  it('starts as many callers at once as concurrency says', async () => {
    const clock = new ManualClock(0)
    const inner = new MemoryLockBackend({ clock })
    let inFlight = 0
    let most = 0
    const backend: DistLockBackend = {
      tryAcquire: async (key: string, ttl: Duration) => {
        inFlight += 1
        most = Math.max(most, inFlight)
        await Promise.resolve()
        inFlight -= 1

        return inner.tryAcquire(key, ttl)
      },
      extend: (lease: LockLease, ttl: Duration) => inner.extend(lease, ttl),
      release: (lease: LockLease) => inner.release(lease),
    }
    const cases = distLockBackendContract(() => ({ backend, elapse: d => clock.advance(d) }), { concurrency: 40 })

    await cases.find(c => c.name === 'grants a free key to exactly one of many callers at once')!.run()

    expect(most).toBe(40)
  })
})
