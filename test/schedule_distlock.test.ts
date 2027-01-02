import { createApplication } from '@caffeinejs/application'
import { CaffeineIoC, Profile, token } from '@caffeinejs/di'
import { DistLock, DistributedLock, ErrLockLost, IDistLock, type LockLease } from '@caffeinejs/distlock'
import { MemoryLockBackend } from '@caffeinejs/distlock/backend/memory'
import {
  Cron,
  type CronOptions,
  type JobFunction,
  Schedule,
  type ScheduleBuilder,
  ScheduledJobs,
  Scheduler,
} from '@caffeinejs/schedule'
import { type Duration, Hour, Minute, Second } from '@caffeinejs/std/duration'
import { afterEach, describe, expect, it, vi } from 'vitest'

/**
 * `Schedule` with the `DistLock` of `@caffeinejs/distlock` as its lock. The applications of a test share one backend, as
 * replicas share a store. A change to `DistLock` that breaks the fit breaks this file.
 */

// Checked by the compiler only: it is never called.
function fits(): void {
  Schedule(s => s.lock(DistLock))
  Schedule(s => s.lock(IDistLock('reports'), { hold: Minute, ttl: Minute }))
  // @ts-expect-error a token that resolves to something that is not a lock
  Schedule(s => s.lock(token<{ name: string }>(Symbol('x'))))
}
void fits

const START = Date.UTC(2026, 11, 29, 10, 2)
const at = (hour: number, minute: number, second = 0) => Date.UTC(2026, 11, 29, hour, minute, second)

const opened: Array<() => Promise<unknown>> = []

afterEach(async () => {
  vi.useRealTimers()

  await Promise.all(opened.splice(0).map(close => close()))
})

function fakeTime(): void {
  // `performance` too: the application measures its shutdown budget with it.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'], now: START })
}

interface ReplicaOptions {
  readonly profile?: string
  readonly lock?: (schedule: ScheduleBuilder) => unknown
  /** Whether `Schedule` is installed before the lock service. */
  readonly scheduleFirst?: boolean
}

/** One application on the shared store, ready to run. */
async function replica(backend: MemoryLockBackend, options: ReplicaOptions = {}) {
  const { profile, lock = (s: ScheduleBuilder) => s.lock(DistLock), scheduleFirst = false } = options
  const container = new CaffeineIoC(profile === undefined ? { decorators: false } : { profiles: [profile] })
  const schedule = Schedule(s => void lock(s))
  const locks = DistributedLock(d => d.backend(backend))
  const app = createApplication({ container, logger: false }).shutdown(s => s.drainDelay(0).signals(false))
  for (const feature of scheduleFirst ? [schedule, locks] : [locks, schedule]) {
    app.install(feature)
  }
  opened.push(() => app.close())
  await app.bootstrap()

  return app
}

type Replica = Awaited<ReturnType<typeof replica>>

function add(app: Replica, expression: string, run: JobFunction, options?: CronOptions): void {
  app.container.get(Scheduler).add('a', expression, run, options)
}

/** A job that takes `span`, and records when each run started and whether two ever ran at once. */
function lasting(span: Duration) {
  const runs: number[] = []
  let running = 0
  let most = 0

  return {
    runs,
    get most() {
      return most
    },
    run: async () => {
      runs.push(Date.now())
      most = Math.max(most, ++running)
      await new Promise(resolve => setTimeout(resolve, span))
      running--
    },
  }
}

const job = lasting(Second)

@ScheduledJobs()
@Profile('schedule-distlock')
class Jobs {
  @Cron('import', '*/5 * * * *')
  run(): Promise<void> {
    return job.run()
  }
}
void Jobs

describe('Schedule with the DistLock of @caffeinejs/distlock', () => {
  it('runs a job once each time it is due, in three applications', async () => {
    const backend = new MemoryLockBackend()
    const apps = await Promise.all([1, 2, 3].map(() => replica(backend, { profile: 'schedule-distlock' })))
    fakeTime()
    for (const app of apps) {
      await app.run()
    }

    await vi.advanceTimersByTimeAsync(58 * Minute + Second)

    expect(job.runs).toEqual(Array.from({ length: 12 }, (_, i) => at(10, 5 * (i + 1))))
    expect(job.most).toBe(1)
  })

  it('runs a job that takes almost all of its period again at the next one', async () => {
    const backend = new MemoryLockBackend()
    const long = lasting(59 * Minute + 50 * Second)
    const apps = [await replica(backend), await replica(backend)]
    fakeTime()
    for (const app of apps) {
      add(app, '0 * * * *', long.run)
      await app.run()
    }

    await vi.advanceTimersByTimeAsync(2 * Hour)

    expect(long.runs).toEqual([at(11, 0), at(12, 0)])
    expect(long.most).toBe(1)

    // The run in progress ends, which the close waits for, and no other starts.
    for (const app of apps) {
      app.container.get(Scheduler).remove('a')
    }
    await vi.advanceTimersByTimeAsync(Hour)
  })

  it.each([
    { late: 2, runs: 0 },
    { late: 45, runs: 1 },
  ])('runs $runs times in a replica that is $late seconds late', async ({ late, runs }) => {
    const backend = new MemoryLockBackend()
    const onTime = lasting(0)
    const behind = lasting(0)
    const one = await replica(backend)
    const two = await replica(backend)
    fakeTime()
    add(one, '0 0 * * * *', onTime.run)
    add(two, `${late} 0 * * * *`, behind.run)
    await one.run()
    await two.run()

    await vi.advanceTimersByTimeAsync(Hour)

    expect(onTime.runs).toEqual([at(11, 0)])
    expect(behind.runs).toHaveLength(runs)
  })

  it('keeps the lock for a hold longer than its ttl', async () => {
    const backend = new MemoryLockBackend()
    const onTime = lasting(0)
    const behind = lasting(0)
    const lock = (s: ScheduleBuilder) => s.lock(DistLock, { hold: Minute, ttl: 10 * Second })
    const one = await replica(backend, { lock })
    const two = await replica(backend, { lock })
    fakeTime()
    add(one, '0 0 * * * *', onTime.run)
    add(two, '59 0 * * * *', behind.run)
    await one.run()
    await two.run()

    await vi.advanceTimersByTimeAsync(Hour)

    expect(onTime.runs).toEqual([at(11, 0)])
    expect(behind.runs).toEqual([])
    await expect(backend.tryAcquire('schedule:a', Second)).resolves.toBeDefined()
  })

  it('finds a lock service installed after it', async () => {
    const backend = new MemoryLockBackend()
    const app = await replica(backend, { scheduleFirst: true })
    await app.run()
    add(app, '0 3 1 1 *', () => {})

    await expect(app.container.get(Scheduler).trigger('a')).resolves.toEqual({ executed: true })

    await expect(backend.tryAcquire('schedule:a', Second)).resolves.toBeUndefined()
  })

  it('uses the named lock service it was given, and not the other one', async () => {
    const unnamed = new MemoryLockBackend()
    const named = new MemoryLockBackend()
    const app = createApplication({ container: new CaffeineIoC({ decorators: false }), logger: false })
      .install(DistributedLock(d => d.backend(unnamed)))
      .install(DistributedLock('reports', d => d.backend(named)))
      .install(Schedule(s => s.lock(IDistLock('reports'))))
      .shutdown(s => s.drainDelay(0).signals(false))
    opened.push(() => app.close())
    await app.run()
    app.container.get(Scheduler).add('a', '0 3 1 1 *', () => {})

    await app.container.get(Scheduler).trigger('a')

    expect(named.size).toBe(1)
    expect(unnamed.size).toBe(0)
  })

  it('gives each run the fencing token the store granted, whichever application has it', async () => {
    const backend = new MemoryLockBackend()
    const one = await replica(backend)
    const two = await replica(backend)
    const tokens: Array<number | undefined> = []
    for (const app of [one, two]) {
      await app.run()
      add(app, '0 3 1 1 *', run => void tokens.push(run.fencingToken), { lock: { hold: 0 } })
    }

    for (const app of [one, two, one]) {
      await app.container.get(Scheduler).trigger('a')
    }

    expect(tokens).toEqual([1, 2, 3])
  })

  it('aborts a run whose key the store no longer has', async () => {
    let granted: LockLease | undefined
    class Recording extends MemoryLockBackend {
      override async tryAcquire(key: string, ttl: Duration): Promise<LockLease | undefined> {
        granted = await super.tryAcquire(key, ttl)
        return granted
      }
    }
    const backend = new Recording()
    const app = await replica(backend)
    fakeTime()
    let signal: AbortSignal | undefined
    add(app, '* * * * *', run => {
      signal = run.signal
      return new Promise<void>(resolve => run.signal.addEventListener('abort', () => resolve()))
    })
    await app.run()

    await vi.advanceTimersByTimeAsync(Minute)
    expect(signal!.aborted).toBe(false)

    await backend.release(granted!)
    // The lock service asks for the key again within a third of its lease.
    await vi.advanceTimersByTimeAsync(10 * Second)

    expect(signal!.reason).toBeInstanceOf(ErrLockLost)
  })

  it('leaves the lock free when an application closes, once its run has ended', async () => {
    const backend = new MemoryLockBackend()
    const app = await replica(backend)
    fakeTime()
    const slow = lasting(5 * Second)
    add(app, '* * * * *', slow.run)
    await app.run()
    await vi.advanceTimersByTimeAsync(Minute)

    let closed = false
    const closing = app.close().then(() => {
      closed = true
    })
    await vi.advanceTimersByTimeAsync(5 * Second - 1)
    expect(closed).toBe(false)
    await expect(backend.tryAcquire('schedule:a', Second)).resolves.toBeUndefined()

    await vi.advanceTimersByTimeAsync(1)
    await closing

    await expect(backend.tryAcquire('schedule:a', Second)).resolves.toBeDefined()
  })

  it('runs a job with a least interval once in all, in replicas started at different times, with a shared startAt', async () => {
    const backend = new MemoryLockBackend()
    const spaced = lasting(0)
    const options = { interval: 15 * Minute, startAt: '2026-12-29T00:00:00Z' }
    const one = await replica(backend)
    const two = await replica(backend)
    fakeTime()
    add(one, '*/5 * * * *', spaced.run, options)
    await one.run()
    await vi.advanceTimersByTimeAsync(4 * Minute)
    add(two, '*/5 * * * *', spaced.run, options)
    await two.run()

    await vi.advanceTimersByTimeAsync(55 * Minute)

    expect(spaced.runs).toEqual([at(10, 15), at(10, 30), at(10, 45), at(11, 0)])
  })

  it('runs a job whose name the application locks for something else', async () => {
    const backend = new MemoryLockBackend()
    const app = await replica(backend)
    fakeTime()
    const election = app.container.get(DistLock).lead('a')
    const quick = lasting(0)
    add(app, '* * * * *', quick.run)
    await app.run()

    await vi.advanceTimersByTimeAsync(Minute + Second)

    expect(election.lock?.key).toBe('a')
    expect(quick.runs).toEqual([at(10, 3)])

    await election.stop()
  })
})
