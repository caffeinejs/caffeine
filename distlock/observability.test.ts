import { subscribe, unsubscribe } from 'node:diagnostics_channel'
import { once } from 'node:events'

import { createApplication } from '@caffeinejs/application'
import { CaffeineIoC } from '@caffeinejs/di'
import { MAX_TIMER_DELAY, Millisecond, Minute, Second } from '@caffeinejs/std/duration'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { DistLockBackend } from './backend.js'
import { FaultyBackend, StalledBackend, track } from './backend.testkit.js'
import { MemoryLockBackend } from './backend/memory/index.js'
import type { DistLockBuilder } from './builder.js'
import { DistLock, type Lock } from './distlock.js'
import type { Election } from './election.js'
import { ErrDistLockConfiguration, ErrLockBackendTimeout, ErrLockNotAcquired } from './errors.js'
import { RecordingLogger } from './log.testkit.js'
import {
  DIST_LOCK_CHANNELS,
  type AcquireContext,
  type ExtendContext,
  type LeadershipAcquiredMessage,
  type LostMessage,
  type OnceContext,
  type ReleaseContext,
  type WithLockContext,
} from './observability/channels.js'
import { DistributedLock } from './plugin.js'
import { ManualClock } from './testing/index.js'

interface Published {
  readonly channel: keyof typeof DIST_LOCK_CHANNELS
  /** The tracing sub-event, or `message` for a plain channel. */
  readonly sub: string
  readonly payload: { service: DistLock } & Record<string, unknown>
}

const opened: Array<() => Promise<unknown>> = []
const stops: Array<() => void> = []

afterEach(async () => {
  vi.useRealTimers()

  for (const stop of stops.splice(0)) {
    stop()
  }

  for (const close of opened.splice(0)) {
    await close()
  }
})

async function newApp(
  backend: DistLockBackend = new MemoryLockBackend(),
  configure?: (d: DistLockBuilder) => void,
): Promise<{ lock: DistLock; log: RecordingLogger; close: () => Promise<void> }> {
  const log = new RecordingLogger()
  const app = createApplication({ container: new CaffeineIoC({ decorators: false }), logger: log }).install(
    DistributedLock(d => {
      d.backend(backend)
      configure?.(d)
    }),
  )

  await app.bootstrap()
  opened.push(() => app.close())

  return { lock: app.container.get(DistLock), log, close: () => app.close() }
}

/** Everything published on every channel, in order, kept to one lock service. */
function record(service: DistLock): Published[] {
  const published: Published[] = []

  for (const channel of Object.keys(DIST_LOCK_CHANNELS) as Array<keyof typeof DIST_LOCK_CHANNELS>) {
    const name = DIST_LOCK_CHANNELS[channel]
    const plain = ['contended', 'lost', 'leadershipAcquired', 'leadershipLost'].includes(channel)
    const subs = plain ? [''] : ['start', 'end', 'error', 'asyncEnd']

    for (const sub of subs) {
      const source = sub === '' ? name : `tracing:${name}:${sub}`
      const onMessage = (message: unknown): void => {
        const payload = message as Published['payload']
        if (payload.service === service) {
          published.push({ channel, sub: sub === '' ? 'message' : sub, payload })
        }
      }

      subscribe(source, onMessage)
      stops.push(() => unsubscribe(source, onMessage))
    }
  }

  return published
}

function ended<T>(published: Published[], channel: Published['channel']): T[] {
  return published.filter(p => p.channel === channel && p.sub === 'asyncEnd').map(p => p.payload as unknown as T)
}

function messages<T>(
  published: Published[],
  channel: 'contended' | 'lost' | 'leadershipAcquired' | 'leadershipLost',
): T[] {
  return published.filter(p => p.channel === channel).map(p => p.payload as unknown as T)
}

/** Each way to ask for a lock, given an empty key. */
const emptyKeyCalls = [
  { method: 'tryAcquire', call: (lock: DistLock) => lock.tryAcquire('') },
  { method: 'acquire', call: (lock: DistLock) => lock.acquire('') },
  { method: 'withLock', call: (lock: DistLock) => lock.withLock('', () => undefined) },
  { method: 'once', call: (lock: DistLock) => lock.once('', () => undefined) },
]

describe('distlock diagnostics channels', () => {
  // A metric or a span is built from the one sub-event every call reaches. Two, or none, and every count and
  // every duration computed from the channel is wrong.
  it('ends every acquisition in exactly one asyncEnd carrying its outcome', async () => {
    const backend = new FaultyBackend()
    const { lock } = await newApp(backend)
    const published = record(lock)

    await lock.tryAcquire('a')
    await lock.tryAcquire('a')
    await lock.acquire('a', { wait: 20, retryDelay: 5 }).catch(() => undefined)
    await lock.acquire('a', { wait: 10 * Second, signal: AbortSignal.abort() }).catch(() => undefined)
    backend.failAcquire = true
    await lock.tryAcquire('b').catch(() => undefined)
    backend.failAcquire = false
    await lock.once('a', () => 'never')

    expect(ended<AcquireContext>(published, 'acquire').map(ctx => [ctx.mode, ctx.outcome])).toEqual([
      ['try', 'acquired'],
      ['try', 'held'],
      ['wait', 'timeout'],
      ['wait', 'aborted'],
      ['try', 'error'],
      ['once', 'held'],
    ])
  })

  it('publishes error before asyncEnd when the call rejects', async () => {
    const { lock } = await newApp()
    await lock.acquire('a', { ttl: 1 * Minute })
    const published = record(lock)

    await expect(lock.acquire('a', { wait: 10, retryDelay: 5 })).rejects.toBeInstanceOf(ErrLockNotAcquired)

    expect(published.filter(p => p.channel === 'acquire').map(p => p.sub)).toEqual([
      'start',
      'end',
      'error',
      'asyncEnd',
    ])
  })

  // A refused call never reaches the backend. An acquire event for it would carry no outcome, no attempts and
  // no wait, and every metric built from the channel would read them as zero.
  it('a refused retryDelay starts no acquisition: no acquire event', async () => {
    const { lock } = await newApp()
    const published = record(lock)

    await expect(lock.acquire('a', { retryDelay: MAX_TIMER_DELAY + 1 })).rejects.toBeInstanceOf(
      ErrDistLockConfiguration,
    )

    expect(published.filter(p => p.channel === 'acquire')).toHaveLength(0)
  })

  it('a refused ttl ends withLock in an error, and starts no acquisition', async () => {
    const { lock } = await newApp()
    const published = record(lock)

    await expect(lock.withLock('a', () => undefined, { ttl: 0, wait: 0 })).rejects.toBeInstanceOf(
      ErrDistLockConfiguration,
    )

    expect(published.map(p => `${p.channel}:${p.sub}`)).toEqual([
      'withLock:start',
      'withLock:end',
      'withLock:error',
      'withLock:asyncEnd',
    ])
  })

  it.each(emptyKeyCalls)('an empty key given to $method publishes nothing', async ({ call }) => {
    const { lock } = await newApp()
    const published = record(lock)

    await expect(call(lock)).rejects.toBeInstanceOf(ErrDistLockConfiguration)

    expect(published).toEqual([])
  })

  // `attempts` is what an acquisition histogram records; it has to agree with what the contention counter saw.
  it('counts one contended message per failed attempt, and one more attempt for the one that took the key', async () => {
    const { lock } = await newApp()
    const held = await lock.acquire('a', { ttl: 1 * Minute })
    const published = record(lock)

    setTimeout(() => void held.release(), 30)
    await lock.acquire('a', { wait: 2 * Second, retryDelay: 5 })

    const [ctx] = ended<AcquireContext>(published, 'acquire')
    const contended = messages(published, 'contended')

    expect(contended.length).toBeGreaterThan(0)
    expect(ctx!.attempts).toBe(contended.length + 1)
    expect(ctx!.outcome).toBe('acquired')
  })

  // An abort is the caller changing its mind. Counting it as a backend failure would page someone for nothing.
  it('tells an aborted acquisition apart from a backend failure', async () => {
    const backend = new FaultyBackend()
    const { lock, log } = await newApp(backend)
    await lock.acquire('a', { ttl: 1 * Minute })
    const published = record(lock)

    const controller = new AbortController()
    setTimeout(() => controller.abort(new Error('gone')), 20)
    await lock.acquire('a', { wait: 10 * Second, retryDelay: 5, signal: controller.signal }).catch(() => undefined)

    expect(ended<AcquireContext>(published, 'acquire')[0]!.outcome).toBe('aborted')
    expect(log.at('warn')).toEqual([])

    backend.failAcquire = true
    await lock.acquire('b').catch(() => undefined)

    expect(ended<AcquireContext>(published, 'acquire')[1]!.outcome).toBe('error')
    expect(log.at('warn').map(r => r.msg)).toEqual(['lock backend failed'])
    expect(log.at('warn')[0]!.fields.err).toBeInstanceOf(Error)
  })

  // The failure a lock exists to prevent: work still running after the key was free for someone else to take.
  it('flags a critical section that outran its lease, and warns about it once', async () => {
    const { lock, log } = await newApp()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const published = record(lock)

    await lock.withLock('a', () => vi.advanceTimersByTimeAsync(40), { ttl: 20 * Millisecond, renew: false })

    expect(ended<WithLockContext>(published, 'withLock')[0]!.lapsed).toBe(true)
    expect(ended<ReleaseContext>(published, 'release')[0]!.lapsed).toBe(true)
    expect(log.at('warn').map(r => r.fields.reason)).toEqual(['lapsed'])
    const lost = messages<LostMessage>(published, 'lost')
    expect(lost).toHaveLength(1)
    expect(lost[0]).toMatchObject({ reason: 'lapsed', renewal: false })
  })

  // Released in time, the work was protected for as long as it asked to be: an alert on lapsed leases must not fire.
  it.each(['withLock', 'once'] as const)(
    'does not call a lock its %s action released in time lapsed (ISS-95)',
    async method => {
      const { lock, log } = await newApp()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
      const published = record(lock)
      const action = async (held: Lock): Promise<void> => {
        await held.release()
        await vi.advanceTimersByTimeAsync(40)
      }

      await (method === 'withLock'
        ? lock.withLock('a', action, { ttl: 20 * Millisecond })
        : lock.once('a', action, { ttl: 20 * Millisecond }))

      expect(ended<WithLockContext | OnceContext>(published, method)[0]!.lapsed).toBe(false)
      expect(log.at('warn')).toEqual([])
    },
  )

  it('does not call a lock lapsed when its once action released it in time and then threw (ISS-95)', async () => {
    const { lock, log } = await newApp()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const published = record(lock)

    await lock
      .once(
        'a',
        async held => {
          await held.release()
          await vi.advanceTimersByTimeAsync(40)
          throw new Error('boom')
        },
        { ttl: 20 * Millisecond },
      )
      .catch(() => undefined)

    expect(ended<OnceContext>(published, 'once')[0]).toMatchObject({ outcome: 'failed', lapsed: false })
    expect(log.at('warn')).toEqual([])
  })

  it('does not call a withLock action lapsed because shutdown released its lock', async () => {
    const { lock, close } = await newApp()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const published = record(lock)

    await lock.withLock(
      'a',
      async held => {
        await close()
        // Released well before its deadline, so nothing below can come from a lease that ran out.
        expect((held.signal.reason as DOMException).name).toBe('AbortError')
        await vi.advanceTimersByTimeAsync(40)
      },
      { ttl: 20 * Millisecond },
    )

    expect(ended<WithLockContext>(published, 'withLock')[0]!.lapsed).toBe(false)
  })

  it('reports an acquisition refused at shutdown as aborted, and warns about nothing', async () => {
    const backend = new MemoryLockBackend()
    await backend.tryAcquire('a', 1 * Minute)
    const { lock, log, close } = await newApp(backend)
    const published = record(lock)

    const contended = once(lock.events, 'contended')
    const waiting = lock.acquire('a', { wait: 10 * Second, retryDelay: 5 * Second }).catch(() => undefined)
    await contended
    await close()
    await waiting
    await lock.acquire('a').catch(() => undefined)

    expect(ended<AcquireContext>(published, 'acquire').map(ctx => [ctx.outcome, ctx.attempts])).toEqual([
      ['aborted', 1],
      ['aborted', 0],
    ])
    expect(log.at('warn')).toEqual([])
  })

  it.each(['withLock', 'once'] as const)(
    'calls a lock lapsed when its %s action released it only after the lease ran out',
    async method => {
      const { lock } = await newApp()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
      const published = record(lock)
      const action = async (held: Lock): Promise<void> => {
        // The event loop was blocked past the deadline: no timer announced the loss.
        vi.setSystemTime(Date.now() + 40)
        await held.release()
      }

      await (method === 'withLock'
        ? lock.withLock('a', action, { ttl: 20 * Millisecond })
        : lock.once('a', action, { ttl: 20 * Millisecond }))

      expect(messages<LostMessage>(published, 'lost').map(lost => lost.reason)).toEqual(['lapsed'])
      expect(ended<WithLockContext | OnceContext>(published, method)[0]!.lapsed).toBe(true)
    },
  )

  it.each(['withLock', 'once'] as const)(
    'calls a lock lapsed when the backend refused to extend it, though its %s action then released it',
    async method => {
      const backend = new FaultyBackend()
      const { lock } = await newApp(backend)
      const published = record(lock)
      const action = async (held: Lock): Promise<void> => {
        backend.stolen = true
        await held.extend()
        await held.release()
      }

      await (method === 'withLock' ? lock.withLock('a', action) : lock.once('a', action))

      expect(ended<WithLockContext | OnceContext>(published, method)[0]!.lapsed).toBe(true)
    },
  )

  it('reports a once refused at shutdown as failed, not as skipped', async () => {
    const { lock, close } = await newApp()
    const published = record(lock)
    await close()

    const error = await lock.once('job', () => 'ran').catch((e: unknown) => e)

    expect(error).toBeInstanceOf(ErrLockNotAcquired)
    const [ctx] = ended<OnceContext>(published, 'once')
    expect([ctx!.outcome, ctx!.lapsed, ctx!.leaseID]).toEqual(['failed', false, undefined])
    expect(ctx!.error).toBe(error)
    expect(ended<AcquireContext>(published, 'acquire').map(c => [c.mode, c.outcome])).toEqual([['once', 'aborted']])
  })

  it('reports a grant refused during shutdown as aborted, with no lease', async () => {
    const backend = new StalledBackend()
    backend.stalled.add('acquire')
    const { lock, log, close } = await newApp(backend)
    const published = record(lock)
    const sent = backend.nextCall('acquire')
    const call = lock.tryAcquire('a')
    await sent
    await close()
    backend.answer('acquire')

    expect(await call).toBeUndefined()
    const [ctx] = ended<AcquireContext>(published, 'acquire')
    expect([ctx!.outcome, ctx!.attempts, ctx!.leaseID]).toEqual(['aborted', 1, undefined])
    expect(log.at('warn')).toEqual([])
  })

  it('announces a lease that ran out by the clock as lost', async () => {
    const { lock } = await newApp()
    const published = record(lock)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })

    const held = await lock.acquire('a', { ttl: 60 * Millisecond, renew: false })
    await vi.advanceTimersByTimeAsync(60)

    const lost = messages<LostMessage>(published, 'lost')
    expect(lost).toHaveLength(1)
    expect(lost[0]).toMatchObject({ leaseID: held.leaseID, reason: 'lapsed', renewal: false })
  })

  it('does not flag a critical section that finished inside its lease', async () => {
    const { lock, log } = await newApp()
    const published = record(lock)

    await lock.withLock('a', () => 'done', { ttl: 1 * Minute })

    const [release] = ended<ReleaseContext>(published, 'release')
    expect(release!.lapsed).toBe(false)
    expect(release!.held).toBeGreaterThanOrEqual(0)
    expect(log.at('warn')).toEqual([])
  })

  // One lease, many events: without a shared ID nothing downstream can tell which acquisition a renewal or a
  // loss belongs to.
  it('ties renewals and the loss that ends them to the lease that started them', async () => {
    const backend = new FaultyBackend()
    const { lock, log } = await newApp(backend)
    const published = record(lock)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })

    // A 60ms lease renews every 20ms: the first renewal extends it, the second finds it taken.
    const held = await lock.acquire('a', { ttl: 60, renew: true })
    await vi.advanceTimersByTimeAsync(20)

    backend.stolen = true
    await vi.advanceTimersByTimeAsync(20)

    const extends_ = ended<ExtendContext>(published, 'extend')
    const [lost] = messages<LostMessage>(published, 'lost')

    expect(extends_[0]).toMatchObject({ leaseID: held.leaseID, renewal: true, outcome: 'extended' })
    expect(extends_.at(-1)).toMatchObject({ leaseID: held.leaseID, renewal: true, outcome: 'lost' })
    expect(lost).toMatchObject({ leaseID: held.leaseID, reason: 'taken', renewal: true })
    expect(held.lost).toBe(true)
    expect(log.at('warn').map(r => r.msg)).toEqual(['lock lease lost'])
  })

  it('carries the fencing token on the acquisition that took the key and on the loss of its lease', async () => {
    const backend = new FaultyBackend()
    const { lock, log } = await newApp(backend)
    const published = record(lock)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })

    const held = await lock.acquire('a', { ttl: 60, renew: true })
    await vi.advanceTimersByTimeAsync(20)

    backend.stolen = true
    await vi.advanceTimersByTimeAsync(20)

    const [acquired] = ended<AcquireContext>(published, 'acquire')
    const [lost] = messages<LostMessage>(published, 'lost')

    expect(acquired!.fencingToken).toBe(held.fencingToken)
    expect(lost!.fencingToken).toBe(held.fencingToken)
    expect(log.at('debug').find(r => r.msg === 'lock acquired')!.fields.fencingToken).toBe(held.fencingToken)
    expect(log.at('warn').find(r => r.msg === 'lock lease lost')!.fields.fencingToken).toBe(held.fencingToken)
  })

  // A renewal is a background timer: a backend failure there reaches whoever watches the channels as the failure it
  // is, and costs the lease only when none lands before the deadline.
  it('reports a renewal the backend failed as an error, and no loss while the lease has time', async () => {
    const backend = new FaultyBackend()
    const { lock, log } = await newApp(backend)
    const published = record(lock)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })

    backend.failExtend = true
    const held = await lock.acquire('a', { ttl: 60 * Millisecond })
    await vi.advanceTimersByTimeAsync(20)

    const extended = ended<ExtendContext>(published, 'extend')
    expect(extended).toHaveLength(1)
    expect(extended[0]).toMatchObject({ renewal: true, outcome: 'error' })
    expect(messages(published, 'lost')).toEqual([])
    expect(held.lost).toBe(false)
    expect(log.at('warn').map(r => r.fields.operation)).toEqual(['extend'])
  })

  it('announces a lease no renewal reached in time as lapsed, after the failures that caused it', async () => {
    const backend = new FaultyBackend()
    const { lock, log } = await newApp(backend)
    const published = record(lock)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })

    backend.failExtend = true
    const held = await lock.acquire('a', { ttl: 60 * Millisecond })
    await vi.advanceTimersByTimeAsync(60)

    // The failures first, then the loss they led to: a listener on both hears them in the order they happened.
    const order = published
      .filter(p => p.channel === 'extend' || p.channel === 'lost')
      .map(p => `${p.channel}:${p.sub}`)
    const failure = ['extend:start', 'extend:end', 'extend:error', 'extend:asyncEnd']
    expect(order).toEqual([...failure, ...failure, 'lost:message'])
    expect(messages<LostMessage>(published, 'lost')[0]).toMatchObject({
      leaseID: held.leaseID,
      reason: 'lapsed',
      renewal: false,
    })
    expect(log.at('warn').map(r => r.fields.operation ?? r.fields.reason)).toEqual(['extend', 'extend', 'lapsed'])
  })

  it.each([
    ['landed', false, 60],
    ['found the key taken', true, 0],
  ])('ends a timed-out extend once, as an error, when its late answer says it %s', async (_answer, stolen, moved) => {
    const backend = new StalledBackend()
    backend.stalled.add('extend')
    backend.stolen = stolen
    const { lock } = await newApp(backend, d => d.backendTimeout(60 * Millisecond))
    const published = record(lock)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const held = await lock.acquire('a', { ttl: 1 * Minute, renew: false })
    const expiresAt = held.expiresAt

    const extending = track(held.extend())
    await vi.advanceTimersByTimeAsync(60)
    backend.answer('extend')
    await vi.advanceTimersByTimeAsync(0)

    expect(extending.error).toBeInstanceOf(ErrLockBackendTimeout)
    // The late answer reached the lock: the context below was left alone, not still waiting for it.
    expect([held.lost, held.expiresAt - expiresAt]).toEqual([stolen, moved])
    expect(ended<ExtendContext>(published, 'extend').map(ctx => [ctx.outcome, ctx.expiresAt])).toEqual([
      ['error', undefined],
    ])
  })

  it('ends an extend queued behind a renewal with outcome lost when the lock is released meanwhile', async () => {
    const backend = new StalledBackend()
    backend.stalled.add('extend')
    const { lock } = await newApp(backend)
    const published = record(lock)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })

    try {
      const held = await lock.acquire('a', { ttl: 300 * Millisecond })
      const reached = backend.nextCall('extend')
      await vi.advanceTimersByTimeAsync(100)
      await reached

      const extending = held.extend()
      const releasing = held.release()
      backend.answer('extend')

      expect(await extending).toBe(false)
      await releasing
      expect(ended<ExtendContext>(published, 'extend').filter(ctx => !ctx.renewal)).toEqual([
        expect.objectContaining({ renewal: false, outcome: 'lost' }),
      ])
    } finally {
      backend.answer('extend')
    }
  })

  // `once` leaves the key standing on success, so a release event there would describe something that did not
  // happen — and a hold-duration metric would record a window as a critical section.
  it('reports each once outcome, and no release after an executed once', async () => {
    const { lock } = await newApp()
    const published = record(lock)

    await lock.once('job', () => 'ran', { ttl: 1 * Minute })
    await lock.once('job', () => 'skipped')
    await lock.once('other', () => Promise.reject(new Error('boom'))).catch(() => undefined)

    expect(ended<OnceContext>(published, 'once').map(ctx => ctx.outcome)).toEqual(['executed', 'skipped', 'failed'])

    const [executed] = ended<OnceContext>(published, 'once')
    const released = ended<ReleaseContext>(published, 'release').map(ctx => ctx.leaseID)
    expect(released).not.toContain(executed!.leaseID)
    expect(released).toHaveLength(1)
  })

  it('reports an explicit extend the backend refused as a lost lease', async () => {
    const backend = new FaultyBackend()
    const { lock } = await newApp(backend)
    const published = record(lock)

    const held = await lock.acquire('a', { ttl: 1 * Minute })
    backend.stolen = true

    expect(await held.extend()).toBe(false)
    expect(ended<ExtendContext>(published, 'extend')[0]).toMatchObject({ renewal: false, outcome: 'lost' })
    expect(messages<LostMessage>(published, 'lost')[0]).toMatchObject({ reason: 'taken', renewal: false })
  })

  // A backend that could not be reached has said nothing about the key, so neither an explicit extend nor a renewal
  // gives the lease up for it: the caller of an extend decides, and a renewal is tried again.
  it('lets an explicit extend the backend failed through without giving the lease up', async () => {
    const backend = new FaultyBackend()
    const { lock, log } = await newApp(backend)
    const published = record(lock)

    const held = await lock.acquire('a', { ttl: 1 * Minute })
    backend.failExtend = true

    await expect(held.extend()).rejects.toThrow('backend down')

    expect(held.lost).toBe(false)
    expect(await lock.tryAcquire('a')).toBeUndefined()
    expect(ended<ExtendContext>(published, 'extend')[0]).toMatchObject({ renewal: false, outcome: 'error' })
    expect(messages(published, 'lost')).toEqual([])
    expect(log.at('warn').map(r => r.msg)).toEqual(['lock backend failed'])
  })

  // `once` leaves the key standing, so no release notices a window that lapsed under its action: the timer on the
  // lease's deadline announces it.
  it('flags a once action that outran its window, and warns about it once', async () => {
    const { lock, log } = await newApp()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const published = record(lock)

    await lock.once('job', () => vi.advanceTimersByTimeAsync(40), { ttl: 20 * Millisecond })

    expect(ended<OnceContext>(published, 'once')[0]).toMatchObject({ outcome: 'executed', lapsed: true })
    expect(ended(published, 'release')).toEqual([])
    const lost = messages<LostMessage>(published, 'lost')
    expect(lost).toHaveLength(1)
    expect(lost[0]).toMatchObject({ reason: 'lapsed' })
    expect(log.at('warn').map(r => r.fields.reason)).toEqual(['lapsed'])
  })

  it('flags a failed once action that outran its window when the key is left standing', async () => {
    const { lock, log } = await newApp()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const published = record(lock)

    await lock
      .once('job', () => vi.advanceTimersByTimeAsync(40).then(() => Promise.reject(new Error('boom'))), {
        ttl: 20 * Millisecond,
        releaseOnError: false,
      })
      .catch(() => undefined)

    expect(ended<OnceContext>(published, 'once')[0]).toMatchObject({ outcome: 'failed', lapsed: true })
    expect(ended(published, 'release')).toEqual([])
    expect(log.at('warn').map(r => r.fields.reason)).toEqual(['lapsed'])
  })

  it('does not announce a once window that closes after its action ended', async () => {
    const { lock, log } = await newApp()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const published = record(lock)

    await lock.once('job', () => 'ran', { ttl: 20 * Millisecond })
    await vi.advanceTimersByTimeAsync(40)

    expect(messages(published, 'lost')).toEqual([])
    expect(log.at('warn')).toEqual([])
  })

  it('reports a lease that ran out with the event loop blocked as lost at the release, and warns once', async () => {
    const { lock, log } = await newApp()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const published = record(lock)

    await lock.withLock(
      'a',
      () => {
        vi.setSystemTime(Date.now() + 40)
      },
      { ttl: 20 * Millisecond, renew: false },
    )

    expect(ended<ReleaseContext>(published, 'release')[0]!.lapsed).toBe(true)
    const lost = messages<LostMessage>(published, 'lost')
    expect(lost).toHaveLength(1)
    expect(lost[0]).toMatchObject({ reason: 'lapsed', renewal: false })
    expect(log.at('warn').map(r => r.fields.reason)).toEqual(['lapsed'])
  })

  it('warns when a once action blocked the event loop past its window', async () => {
    const { lock, log } = await newApp()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const published = record(lock)

    await lock.once(
      'job',
      () => {
        vi.setSystemTime(Date.now() + 40)
      },
      { ttl: 20 * Millisecond },
    )

    expect(ended<OnceContext>(published, 'once')[0]).toMatchObject({ outcome: 'executed', lapsed: true })
    expect(messages(published, 'lost')).toEqual([])
    expect(log.at('warn')).toHaveLength(1)
  })
})

describe('a loss found at the release', () => {
  it('reports a release that finds the key taken as a lost lease, and warns once', async () => {
    const backend = new FaultyBackend()
    const { lock, log } = await newApp(backend)
    const published = record(lock)
    const held = await lock.acquire('a', { ttl: 1 * Minute })
    backend.stolen = true

    await held.release()

    const lost = messages<LostMessage>(published, 'lost')
    expect(lost).toHaveLength(1)
    expect(lost[0]).toMatchObject({
      leaseID: held.leaseID,
      fencingToken: held.fencingToken,
      reason: 'taken',
      renewal: false,
    })
    expect(ended<ReleaseContext>(published, 'release')[0]!.lapsed).toBe(true)
    expect(log.at('warn').map(r => r.fields.reason)).toEqual(['taken'])
  })

  it.each(['withLock', 'once'] as const)(
    'calls a %s call lapsed when the release after its failed action finds the key taken',
    async method => {
      const backend = new FaultyBackend()
      const { lock } = await newApp(backend)
      const published = record(lock)
      const boom = new Error('boom')
      const action = (): never => {
        backend.stolen = true
        throw boom
      }

      await expect(method === 'withLock' ? lock.withLock('a', action) : lock.once('a', action)).rejects.toBe(boom)

      expect(ended<WithLockContext | OnceContext>(published, method)[0]!.lapsed).toBe(true)
    },
  )

  it('calls a withLock call lapsed when the release after its action returned finds the key taken', async () => {
    const backend = new FaultyBackend()
    const { lock } = await newApp(backend)
    const published = record(lock)

    await lock.withLock('a', () => {
      backend.stolen = true
    })

    expect(ended<WithLockContext>(published, 'withLock')[0]!.lapsed).toBe(true)
  })

  it('reports no loss when a release fails inside the lease', async () => {
    const backend = new FaultyBackend()
    const { lock } = await newApp(backend)
    const published = record(lock)
    const held = await lock.acquire('a', { ttl: 1 * Minute })
    backend.failRelease = true

    await expect(held.release()).rejects.toBeInstanceOf(Error)

    expect(messages(published, 'lost')).toEqual([])
    expect(ended<ReleaseContext>(published, 'release')[0]!.lapsed).toBe(false)
  })

  it('keeps the failure on the release event of a lock already lost', async () => {
    const backend = new FaultyBackend()
    const { lock } = await newApp(backend)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const published = record(lock)
    const held = await lock.acquire('a', { ttl: 20 * Millisecond, renew: false })
    const down = new Error('backend down')
    backend.release = () => Promise.reject(down)
    await vi.advanceTimersByTimeAsync(20)

    expect(await held.release()).toBe(false)

    const release = ended<ReleaseContext>(published, 'release')[0]!
    expect(release.error).toBe(down)
    expect(release.lapsed).toBe(true)
    expect(messages(published, 'lost')).toHaveLength(1)
  })

  it('warns once when the release after a failed once action finds the key taken', async () => {
    const backend = new FaultyBackend()
    const { lock, log } = await newApp(backend)
    const published = record(lock)
    const boom = new Error('boom')

    await expect(
      lock.once('a', () => {
        backend.stolen = true
        throw boom
      }),
    ).rejects.toBe(boom)

    expect(messages<LostMessage>(published, 'lost')).toHaveLength(1)
    expect(log.at('warn')).toHaveLength(1)
  })

  it('leaves an `await using` block as it ended when the release finds the key taken', async () => {
    const backend = new FaultyBackend()
    const { lock } = await newApp(backend)
    const published = record(lock)
    const work = async (): Promise<string> => {
      await using held = await lock.acquire('a', { ttl: 1 * Minute })
      backend.stolen = true
      return held.key
    }

    expect(await work()).toBe('a')
    expect(messages<LostMessage>(published, 'lost')).toHaveLength(1)
  })
})

describe('elections', () => {
  it('publishes each attempt of a follower with the mode lead, and none as contended', async () => {
    const clock = new ManualClock(0)
    const backend = new MemoryLockBackend({ clock })
    const first = await newApp(backend, d => d.clock(clock).ttl(45 * Second))
    const second = await newApp(backend, d => d.clock(clock).ttl(45 * Second))
    first.lock.lead('reports')
    await clock.advance(0)
    const published = record(second.lock)

    second.lock.lead('reports')
    await clock.advance(15 * Second)

    expect(ended<AcquireContext>(published, 'acquire').map(ctx => [ctx.mode, ctx.outcome])).toEqual([
      ['lead', 'held'],
      ['lead', 'held'],
    ])
    expect(messages(published, 'contended')).toEqual([])
    expect(second.log.at('trace').map(record => record.fields)).toEqual([
      { key: 'reports', attempt: 1 },
      { key: 'reports', attempt: 1 },
    ])
  })

  // An application subscribes to these by name, so the names are a contract of their own.
  it('publishes each leadership change on the channel of its name', async () => {
    const { lock } = await newApp()
    const seen: string[] = []
    for (const name of ['caffeinejs:distlock:leadership-acquired', 'caffeinejs:distlock:leadership-lost']) {
      const onMessage = (): void => void seen.push(name)
      subscribe(name, onMessage)
      stops.push(() => unsubscribe(name, onMessage))
    }
    const acquired = once(lock.events, 'leadershipAcquired')

    const election = lock.lead('reports')
    await acquired
    await election.stop()

    expect(seen).toEqual(['caffeinejs:distlock:leadership-acquired', 'caffeinejs:distlock:leadership-lost'])
  })

  it.each([
    { reason: 'taken', fault: (backend: FaultyBackend) => (backend.stolen = true) },
    { reason: 'lapsed', fault: (backend: FaultyBackend) => (backend.failExtend = true) },
  ])('says that a leadership whose lease was lost ended as $reason', async ({ reason, fault }) => {
    const backend = new FaultyBackend()
    const { lock } = await newApp(backend, d => d.ttl(60 * Millisecond))
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const published = record(lock)

    const election = lock.lead('reports')
    await vi.advanceTimersByTimeAsync(0)
    const { leaseID, fencingToken } = election.lock!
    fault(backend)
    await vi.advanceTimersByTimeAsync(60)

    expect(messages(published, 'leadershipLost')).toEqual([
      { service: lock, key: 'reports', leaseID, fencingToken, reason },
    ])
  })

  // The metric of who leads counts one up and one down: a step-down that is told twice, or never, skews it for good.
  it.each([
    { how: 'its holder releases the lock', stepDown: (election: Election) => election.lock!.release() },
    {
      how: 'it is stopped twice',
      stepDown: (election: Election) => Promise.all([election.stop(), election.stop()]),
    },
    {
      how: 'it is stopped while the backend is down',
      stepDown: (election: Election, backend: FaultyBackend) => {
        backend.failRelease = true
        return election.stop()
      },
    },
    {
      how: 'its application closes',
      stepDown: (_election: Election, _backend: FaultyBackend, close: () => Promise<void>) => close(),
    },
  ])('publishes one leadershipLost, as released, when $how', async ({ stepDown }) => {
    const backend = new FaultyBackend()
    // Not 1, the token of any first grant, so an event that made up its token shows.
    backend.forgedFencingToken = 42
    const { lock, close } = await newApp(backend)
    const published = record(lock)
    const acquired = once(lock.events, 'leadershipAcquired')
    const election = lock.lead('reports')
    await acquired
    const { leaseID } = election.lock!

    await stepDown(election, backend, close)

    expect(messages(published, 'leadershipAcquired')).toEqual([
      { service: lock, key: 'reports', leaseID, fencingToken: 42 },
    ])
    expect(messages(published, 'leadershipLost')).toEqual([
      { service: lock, key: 'reports', leaseID, fencingToken: 42, reason: 'released' },
    ])
  })

  it('publishes one leadershipLost, as released, when onAcquired fails', async () => {
    const { lock } = await newApp()
    const published = record(lock)
    const lost = once(lock.events, 'leadershipLost')

    const election = lock.lead('reports', { onAcquired: () => Promise.reject(new Error('cannot connect')) })
    await lost
    await election.stop()

    const [gained] = messages<LeadershipAcquiredMessage>(published, 'leadershipAcquired')
    expect(messages(published, 'leadershipLost')).toEqual([{ ...gained, reason: 'released' }])
  })

  it('publishes leadershipLost before the loss, and before the release starts', async () => {
    const backend = new FaultyBackend()
    const { lock } = await newApp(backend, d => d.ttl(60 * Millisecond))
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const published = record(lock)
    const order = () => published.splice(0).map(p => `${p.channel}:${p.sub}`)
    const election = lock.lead('reports')
    await vi.advanceTimersByTimeAsync(0)
    order()

    backend.stolen = true
    await vi.advanceTimersByTimeAsync(20)
    expect(order().filter(name => !name.startsWith('extend'))).toEqual(['leadershipLost:message', 'lost:message'])

    backend.stolen = false
    await vi.advanceTimersByTimeAsync(60)
    order()
    await election.stop()
    expect(order()).toEqual(['leadershipLost:message', 'release:start', 'release:end', 'release:asyncEnd'])
  })

  it('publishes no leadership for a key granted to an election that was stopped meanwhile', async () => {
    const backend = new StalledBackend()
    const { lock } = await newApp(backend)
    const published = record(lock)
    backend.stalled.add('acquire')
    const reached = backend.nextCall('acquire')
    const election = lock.lead('reports')
    await reached

    const stopped = election.stop()
    backend.answer('acquire')
    await stopped

    expect(ended<AcquireContext>(published, 'acquire').map(ctx => [ctx.mode, ctx.outcome])).toEqual([
      ['lead', 'acquired'],
    ])
    expect(messages(published, 'leadershipAcquired')).toEqual([])
    expect(messages(published, 'leadershipLost')).toEqual([])
  })

  it('publishes an attempt that failed, or was granted too late, with the mode lead, and none as contended', async () => {
    const clock = new ManualClock(0)
    const inner = new MemoryLockBackend({ clock })
    let answer: 'down' | 'late' | 'well' = 'down'
    const backend: DistLockBackend = {
      tryAcquire: async (key, ttl) => {
        if (answer === 'down') {
          throw new Error('backend down')
        }
        const lease = await inner.tryAcquire(key, ttl)
        return answer === 'late' && lease !== undefined ? { ...lease, expiresAt: clock.now() } : lease
      },
      extend: (lease, ttl) => inner.extend(lease, ttl),
      release: lease => inner.release(lease),
    }
    const { lock } = await newApp(backend, d => d.clock(clock).ttl(45 * Second))
    const published = record(lock)

    lock.lead('reports')
    await clock.advance(0)
    answer = 'late'
    await clock.advance(15 * Second)
    answer = 'well'
    await clock.advance(15 * Second)

    expect(ended<AcquireContext>(published, 'acquire').map(ctx => [ctx.mode, ctx.outcome])).toEqual([
      ['lead', 'error'],
      ['lead', 'held'],
      ['lead', 'acquired'],
    ])
    expect(messages(published, 'contended')).toEqual([])
    expect(messages(published, 'leadershipAcquired')).toHaveLength(1)
  })

  it('still publishes contended for a caller that finds the key held by a leader', async () => {
    const { lock } = await newApp()
    const acquired = once(lock.events, 'leadershipAcquired')
    lock.lead('reports')
    await acquired
    const published = record(lock)

    await lock.tryAcquire('reports')
    await lock.once('reports', () => 'never')
    await lock.acquire('reports', { wait: 0 }).catch(() => undefined)

    expect(ended<AcquireContext>(published, 'acquire').map(ctx => ctx.mode)).toEqual(['try', 'once', 'wait'])
    expect(messages(published, 'contended')).toHaveLength(3)
  })
})

describe('distlock logging', () => {
  it('writes to the application logger, as a child named distlock, when .logger() is never called', async () => {
    const { lock, log } = await newApp()

    await lock.withLock('a', () => 'done')
    await lock.once('job', () => 'ran')

    const records = log.records.filter(r => r.msg.startsWith('lock '))
    expect(records.map(r => r.msg)).toEqual(['lock acquired', 'lock released', 'lock acquired', 'lock once settled'])
    expect(records.every(r => r.bindings.name === 'distlock')).toBe(true)
  })

  it('writes nothing when .logger(false) is given', async () => {
    const { lock, log } = await newApp(undefined, d => d.logger(false))

    await lock.withLock('a', () => 'done')
    await lock.acquire('a', { ttl: 1 * Minute })
    await lock.acquire('a', { wait: 10, retryDelay: 5 }).catch(() => undefined)

    expect(log.records.filter(r => r.msg.startsWith('lock '))).toEqual([])
  })

  it('writes to the logger given to .logger()', async () => {
    const own = new RecordingLogger()
    const { lock, log } = await newApp(undefined, d => d.logger(own))

    await lock.withLock('a', () => 'done')

    expect(own.records.map(r => r.msg)).toEqual(['lock acquired', 'lock released'])
    expect(log.records.filter(r => r.msg.startsWith('lock '))).toEqual([])
  })

  it('warns once when an acquisition times out, and keeps attempts at trace', async () => {
    const { lock, log } = await newApp()
    await lock.acquire('a', { ttl: 1 * Minute })

    await lock.acquire('a', { wait: 20, retryDelay: 5 }).catch(() => undefined)

    expect(log.at('warn').map(r => r.msg)).toEqual(['lock acquisition timed out'])
    expect(log.at('trace').every(r => r.msg === 'lock contended')).toBe(true)
    expect(log.at('trace').length).toBeGreaterThan(0)
  })
})
