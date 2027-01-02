import { Minute, Second } from '@caffeinejs/std/duration'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { ErrorHandlers } from './error_handler.js'
import { ErrScheduleLock } from './errors.js'
import type { JobRunEvent } from './events.js'
import { MemoryLock } from './lock.testkit.js'
import { RecordingLogger } from './log.testkit.js'
import { CaffeineScheduler } from './scheduler.js'

beforeEach(() => {
  // `performance` too: it is what a run is timed with.
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'],
    now: Date.UTC(2026, 11, 29, 10, 2),
  })
})

afterEach(() => {
  vi.useRealTimers()
})

function scheduler(options: { lock?: MemoryLock; handlers?: ErrorHandlers } = {}) {
  const log = new RecordingLogger()
  const events: JobRunEvent[] = []
  const s = new CaffeineScheduler(log, options.handlers ?? new Map(), 'UTC', options.lock)
  s.events.on('run', event => void events.push(event))

  return { scheduler: s, log, events }
}

const twoSeconds = () => new Promise(resolve => setTimeout(resolve, 2 * Second))

describe('the run event', () => {
  it('says how long a job took, once for each planned run', async () => {
    const { scheduler: s, events } = scheduler()
    s.add('a', '* * * * *', twoSeconds)

    s.start()
    await vi.advanceTimersByTimeAsync(2 * Minute + 2 * Second)

    expect(events).toEqual([
      { name: 'a', outcome: 'executed', duration: 2 * Second },
      { name: 'a', outcome: 'executed', duration: 2 * Second },
    ])
  })

  it('comes before a trigger settles', async () => {
    const { scheduler: s, events } = scheduler()
    s.add('a', '0 3 1 1 *', () => {})
    s.start()

    await s.trigger('a')

    expect(events).toEqual([{ name: 'a', outcome: 'executed', duration: 0 }])
  })

  it('carries what the job threw', async () => {
    const boom = new Error('boom')
    const { scheduler: s, events } = scheduler()
    s.add('a', '* * * * *', async () => {
      await twoSeconds()
      throw boom
    })

    s.start()
    await vi.advanceTimersByTimeAsync(Minute + 2 * Second)

    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ name: 'a', outcome: 'failed', duration: 2 * Second })
    expect(events[0]!.error).toBe(boom)
  })

  it('carries what an error handler threw in its place', async () => {
    const replaced = new Error('replaced')
    const handlers: ErrorHandlers = new Map([
      [
        Error,
        () => {
          throw replaced
        },
      ],
    ])
    const { scheduler: s, events } = scheduler({ handlers })
    s.add('a', '* * * * *', () => {
      throw new Error('boom')
    })

    s.start()
    await vi.advanceTimersByTimeAsync(Minute)

    expect(events).toHaveLength(1)
    expect(events[0]!.error).toBe(replaced)
  })

  it('tells a skipped run from one that ran, each on the events of its own scheduler', async () => {
    const lock = new MemoryLock()
    const one = scheduler({ lock })
    const two = scheduler({ lock })
    for (const { scheduler: s } of [one, two]) {
      s.add('a', '* * * * *', () => {})
      s.start()
    }

    await vi.advanceTimersByTimeAsync(Minute)

    expect(one.events).toEqual([{ name: 'a', outcome: 'executed', duration: 0 }])
    expect(two.events).toEqual([{ name: 'a', outcome: 'skipped' }])
  })

  it('times the job alone, not its wait for the lock nor the hold', async () => {
    const lock = new MemoryLock()
    lock.gate = new Promise(resolve => setTimeout(resolve, 63 * Second))
    const { scheduler: s, events } = scheduler({ lock })
    s.add('a', '* * * * *', twoSeconds)

    s.start()
    await vi.advanceTimersByTimeAsync(Minute + 4 * Second)
    expect(events).toEqual([])
    await vi.advanceTimersByTimeAsync(Second)

    expect(events).toEqual([{ name: 'a', outcome: 'executed', duration: 2 * Second }])
  })

  it('has no duration when the lock could not be taken', async () => {
    const lock = new MemoryLock()
    lock.failure = new Error('store down')
    const { scheduler: s, events } = scheduler({ lock })
    s.add('a', '* * * * *', () => {})

    s.start()
    await vi.advanceTimersByTimeAsync(Minute)

    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ name: 'a', outcome: 'failed' })
    expect(events[0]!.duration).toBeUndefined()
    expect(events[0]!.error).toBeInstanceOf(ErrScheduleLock)
  })
})

describe('a listener that fails', () => {
  const broken = new Error('listener')

  it.each([
    {
      how: 'throws',
      listener: () => {
        throw broken
      },
    },
    { how: 'rejects', listener: () => Promise.reject(broken) },
  ])('is logged once and fails no run when it $how', async ({ listener }) => {
    const { scheduler: s, log } = scheduler()
    s.events.on('run', listener)
    s.add('a', '0 3 1 1 *', () => {})
    s.start()

    await expect(s.trigger('a')).resolves.toEqual({ executed: true })
    await expect(s.trigger('a')).resolves.toEqual({ executed: true })
    await vi.advanceTimersByTimeAsync(0)

    expect(log.at('warn')).toHaveLength(1)
    expect(log.at('warn')[0]!.fields.err).toBe(broken)
    expect(log.at('error')).toEqual([])
  })
})
