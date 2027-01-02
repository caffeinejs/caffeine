import { Day, type Duration, Hour, MAX_TIMER_DELAY, Minute, Second } from '@caffeinejs/std/duration'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { type CronExpression, everyCron } from './cron.js'
import type { ErrorHandlers } from './error_handler.js'
import { ErrScheduleConfiguration, ErrScheduleLock } from './errors.js'
import type { JobLockOptions } from './lock.js'
import { MemoryLock } from './lock.testkit.js'
import { RecordingLogger } from './log.testkit.js'
import { CaffeineScheduler } from './scheduler.js'
import { held, recording } from './scheduler.testkit.js'

/** Two schedulers on one lock stand in for two replicas. A late one has the job on an expression some seconds later. */

const START = Date.UTC(2026, 11, 29, 10, 2)

const at = (hour: number, minute: number, second = 0) => Date.UTC(2026, 11, 29, hour, minute, second)

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: START })
})

afterEach(() => {
  vi.useRealTimers()
})

function replica(lock: MemoryLock, defaults?: JobLockOptions, handlers: ErrorHandlers = new Map()) {
  const log = new RecordingLogger()

  return { scheduler: new CaffeineScheduler(log, handlers, 'UTC', lock, defaults), log }
}

/** A job that takes `span` of the driven clock, and records when each run started. */
function lasting(span: Duration) {
  const { run, runs } = recording()

  return {
    runs,
    run: async () => {
      run()
      await new Promise(resolve => setTimeout(resolve, span))
    },
  }
}

describe('a job due in two replicas', () => {
  it('runs in one of them, each time it is due', async () => {
    const lock = new MemoryLock()
    const a = recording()
    const b = recording()
    const one = replica(lock).scheduler
    const two = replica(lock).scheduler
    one.add('a', '*/5 * * * *', a.run)
    two.add('a', '*/5 * * * *', b.run)

    one.start()
    two.start()
    await vi.advanceTimersByTimeAsync(10 * Minute)

    expect([...a.runs, ...b.runs].toSorted()).toEqual([at(10, 5), at(10, 10)])
    // Each replica asks once for each run, and one that is refused does not ask again.
    expect(lock.attempts).toHaveLength(4)
  })

  it.each([
    { late: 29, runs: 0 },
    { late: 31, runs: 1 },
  ])('runs $runs times in a replica that is $late seconds late', async ({ late, runs }) => {
    const lock = new MemoryLock()
    const onTime = recording()
    const behind = recording()
    const one = replica(lock).scheduler
    const two = replica(lock).scheduler
    one.add('a', '0 0 * * * *', onTime.run)
    two.add('a', `${late} 0 * * * *`, behind.run)

    one.start()
    two.start()
    await vi.advanceTimersByTimeAsync(Hour)

    expect(onTime.runs).toEqual([at(11, 0)])
    expect(behind.runs).toHaveLength(runs)
  })

  it('is not repeated by the late one after it failed', async () => {
    const lock = new MemoryLock()
    const behind = recording()
    const one = replica(lock).scheduler
    const two = replica(lock).scheduler
    one.add('a', '0 0 * * * *', () => {
      throw new Error('boom')
    })
    two.add('a', '2 0 * * * *', behind.run)

    one.start()
    two.start()
    await vi.advanceTimersByTimeAsync(Hour)

    expect(lock.taken).toHaveLength(1)
    expect(behind.runs).toEqual([])
  })

  it('runs in both when it opts out, and takes no lock', async () => {
    const lock = new MemoryLock()
    const a = recording()
    const b = recording()
    const one = replica(lock).scheduler
    const two = replica(lock).scheduler
    one.add('a', '*/5 * * * *', a.run, { lock: false })
    two.add('a', '*/5 * * * *', b.run, { lock: false })

    one.start()
    two.start()
    await vi.advanceTimersByTimeAsync(5 * Minute)

    expect(a.runs).toEqual([at(10, 5)])
    expect(b.runs).toEqual([at(10, 5)])
    expect(lock.taken).toEqual([])
  })

  it('does not hold back another job due at the same time', async () => {
    const lock = new MemoryLock()
    const a = recording()
    const b = recording()
    for (const { scheduler } of [replica(lock), replica(lock)]) {
      scheduler.add('a', '*/5 * * * *', a.run)
      scheduler.add('b', '*/5 * * * *', b.run)
      scheduler.start()
    }

    await vi.advanceTimersByTimeAsync(5 * Minute)

    expect(a.runs).toEqual([at(10, 5)])
    expect(b.runs).toEqual([at(10, 5)])
  })
})

describe('how long the lock is kept', () => {
  const cases: Array<{ due: string; expression: CronExpression; first: number; hold: Duration }> = [
    { due: 'every minute', expression: '* * * * *', first: at(10, 3), hold: 30 * Second },
    { due: 'every 10 seconds', expression: '*/10 * * * * *', first: at(10, 2, 10), hold: 5 * Second },
    { due: 'once, at a date', expression: new Date(at(10, 3)), first: at(10, 3), hold: 30 * Second },
  ]

  it.each(cases)('is $hold ms for a quick job due $due', async ({ expression, first, hold }) => {
    const lock = new MemoryLock()
    const { scheduler } = replica(lock)
    scheduler.add('a', expression, () => {})

    scheduler.start()
    await vi.advanceTimersByTimeAsync(first - START)
    expect(lock.held('schedule:a')).toBe(true)

    await vi.advanceTimersByTimeAsync(hold - 1)
    expect(lock.held('schedule:a')).toBe(true)

    await vi.advanceTimersByTimeAsync(1)
    expect(lock.held('schedule:a')).toBe(false)
  })

  it('never blocks the next run of a frequent job by default', async () => {
    const lock = new MemoryLock()
    const job = lasting(Second)
    for (const { scheduler } of [replica(lock), replica(lock)]) {
      scheduler.add('a', '*/10 * * * * *', job.run)
      scheduler.start()
    }

    await vi.advanceTimersByTimeAsync(Minute)

    expect(job.runs).toEqual([10, 20, 30, 40, 50, 60].map(second => START + second * Second))
  })

  it('is half the interval of a job whose interval no expression can say', async () => {
    const lock = new MemoryLock()
    const { scheduler } = replica(lock)
    const every = everyCron(45 * Second)!
    scheduler.add('a', every.expression, () => {}, every.options)

    scheduler.start()
    await vi.advanceTimersByTimeAsync(at(10, 2, 15) - START)
    expect(lock.held('schedule:a')).toBe(true)

    await vi.advanceTimersByTimeAsync(22.5 * Second - 1)
    expect(lock.held('schedule:a')).toBe(true)

    await vi.advanceTimersByTimeAsync(1)
    expect(lock.held('schedule:a')).toBe(false)
  })

  it('does not keep the process alive', async () => {
    const lock = new MemoryLock()
    const { scheduler } = replica(lock)
    scheduler.add('a', '0 3 1 1 *', () => {})
    scheduler.start()
    vi.useRealTimers()
    const before = process.getActiveResourcesInfo().filter(kind => kind === 'Timeout').length

    await scheduler.trigger('a')
    await scheduler.stop(10 * Second)

    expect(lock.held('schedule:a')).toBe(true)
    expect(process.getActiveResourcesInfo().filter(kind => kind === 'Timeout')).toHaveLength(before)
    lock.close()
  })

  it('ends with a run that took longer, so that the next one goes ahead', async () => {
    const lock = new MemoryLock()
    const job = lasting(59 * Second)
    const { scheduler } = replica(lock)
    scheduler.add('a', '* * * * *', job.run)

    scheduler.start()
    await vi.advanceTimersByTimeAsync(Minute + 59 * Second - 1)
    expect(lock.held('schedule:a')).toBe(true)

    await vi.advanceTimersByTimeAsync(1)
    expect(lock.held('schedule:a')).toBe(false)

    await vi.advanceTimersByTimeAsync(Second)
    expect(job.runs).toEqual([at(10, 3), at(10, 4)])
  })

  it('is what the job says, or else what the application says', async () => {
    const lock = new MemoryLock()
    const { scheduler } = replica(lock, { hold: 20 * Second, ttl: 2 * Minute })
    scheduler.add('own', '* * * * *', () => {}, { lock: { hold: 10 * Second, ttl: Minute } })
    scheduler.add('shared', '* * * * *', () => {})
    scheduler.add('mixed', '* * * * *', () => {}, { lock: { hold: undefined, ttl: Minute } })
    scheduler.add('brief', '* * * * *', () => {}, { lock: { hold: 10 * Second } })

    scheduler.start()
    await vi.advanceTimersByTimeAsync(Minute + 10 * Second)
    const names = ['own', 'shared', 'mixed', 'brief']
    expect(names.map(name => lock.held(`schedule:${name}`))).toEqual([false, true, true, false])

    await vi.advanceTimersByTimeAsync(10 * Second)
    expect(names.map(name => lock.held(`schedule:${name}`))).toEqual([false, false, false, false])
    expect(Object.fromEntries(lock.taken.map(({ key, ttl }) => [key, ttl]))).toEqual({
      'schedule:own': Minute,
      'schedule:shared': 2 * Minute,
      'schedule:mixed': Minute,
      'schedule:brief': 2 * Minute,
    })
  })

  it('leaves the ttl to the lock service when nobody sets it', async () => {
    const lock = new MemoryLock()
    const { scheduler } = replica(lock)
    scheduler.add('a', '* * * * *', () => {})

    scheduler.start()
    await vi.advanceTimersByTimeAsync(Minute)

    expect(lock.taken).toEqual([{ key: 'schedule:a', ttl: undefined }])
  })

  it('ends with the run when the hold is 0', async () => {
    const lock = new MemoryLock()
    const { run, release } = held()
    const { scheduler } = replica(lock)
    scheduler.add('a', '* * * * *', run, { lock: { hold: 0 } })

    scheduler.start()
    await vi.advanceTimersByTimeAsync(Minute)
    expect(lock.held('schedule:a')).toBe(true)

    release()
    await vi.advanceTimersByTimeAsync(0)
    expect(lock.held('schedule:a')).toBe(false)
  })

  it('is the hold that was set even when it blocks the next run', async () => {
    const lock = new MemoryLock()
    const { run, runs } = recording()
    const { scheduler } = replica(lock)
    scheduler.add('a', '* * * * *', run, { lock: { hold: 90 * Second } })

    scheduler.start()
    await vi.advanceTimersByTimeAsync(3 * Minute)

    expect(runs).toEqual([at(10, 3), at(10, 5)])
  })

  it('is what a timer can wait when the hold is longer', async () => {
    const lock = new MemoryLock()
    const { scheduler } = replica(lock)
    scheduler.add('a', '0 3 1 1 *', () => {}, { lock: { hold: 40 * Day } })
    scheduler.start()
    await scheduler.trigger('a')
    // Stopped, so that no timer of croner is on the way.
    scheduler.remove('a')

    await vi.advanceTimersByTimeAsync(MAX_TIMER_DELAY - 1)
    expect(lock.held('schedule:a')).toBe(true)

    await vi.advanceTimersByTimeAsync(1)
    expect(lock.held('schedule:a')).toBe(false)
  })

  it('leaves no timer behind once the lock is given back', async () => {
    const lock = new MemoryLock()
    const { scheduler } = replica(lock)
    scheduler.add('a', '* * * * *', () => {})

    scheduler.start()
    await vi.advanceTimersByTimeAsync(Minute)
    await scheduler.stop(10 * Second)
    expect(lock.held('schedule:a')).toBe(true)

    lock.close()

    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('a lock that fails', () => {
  it('aborts the run with the reason the lock was lost for', async () => {
    const lock = new MemoryLock()
    const reason = new Error('lost')
    const { run, signals, release } = held()
    const { scheduler } = replica(lock)
    scheduler.add('a', '* * * * *', run)

    scheduler.start()
    await vi.advanceTimersByTimeAsync(Minute)
    expect(signals[0]!.aborted).toBe(false)

    lock.lose('schedule:a', reason)
    expect(signals[0]!.reason).toBe(reason)
    release()
  })

  it('starts the run aborted when the lock is lost by the time it is granted', async () => {
    const lock = new MemoryLock()
    lock.lostOnGrant = new Error('lost')
    const reasons: unknown[] = []
    const { scheduler } = replica(lock)
    scheduler.add('a', '0 3 1 1 *', ({ signal }) => void reasons.push(signal.reason))
    scheduler.start()

    await scheduler.trigger('a')

    expect(reasons).toHaveLength(1)
    expect(reasons[0]).toBe(lock.lostOnGrant)

    // There is nothing to hold, nor to give back.
    await vi.advanceTimersByTimeAsync(30 * Second)
    expect(lock.releases).toEqual([])
  })

  it.each([
    { when: 'as the run ends', hold: 0 },
    { when: 'after the run', hold: 10 * Second },
  ])('does not abort the run when the lock is given back $when', async ({ hold }) => {
    const lock = new MemoryLock()
    const { run, signals, release } = held()
    const { scheduler } = replica(lock)
    scheduler.add('a', '* * * * *', run, { lock: { hold } })

    scheduler.start()
    await vi.advanceTimersByTimeAsync(Minute)
    release()
    await vi.advanceTimersByTimeAsync(10 * Second)

    expect(lock.held('schedule:a')).toBe(false)
    expect(signals[0]!.aborted).toBe(false)
  })

  it('gives the lock back before an error handler runs, when the hold is over', async () => {
    const lock = new MemoryLock()
    const whileHandling: boolean[] = []
    const handlers: ErrorHandlers = new Map([[Error, () => void whileHandling.push(lock.held('schedule:a'))]])
    const { scheduler } = replica(lock, { hold: 0 }, handlers)
    scheduler.add('a', '* * * * *', () => {
      throw new Error('boom')
    })

    scheduler.start()
    await vi.advanceTimersByTimeAsync(Minute)

    expect(whileHandling).toEqual([false])
  })

  it('does not run the job, hands the failure to its handler, and tries again at the next run', async () => {
    const lock = new MemoryLock()
    const down = new Error('store down')
    const handled: unknown[] = []
    const handlers: ErrorHandlers = new Map([[ErrScheduleLock, (_, error) => void handled.push(error)]])
    const { run, runs } = recording()
    const { scheduler, log } = replica(lock, {}, handlers)
    scheduler.add('a', '* * * * *', run)

    lock.failure = down
    scheduler.start()
    await vi.advanceTimersByTimeAsync(Minute)

    expect(runs).toEqual([])
    expect(handled).toHaveLength(1)
    expect(handled[0]).toBeInstanceOf(ErrScheduleLock)
    expect(handled[0]).toMatchObject({ code: 'ERR_SCHEDULE_LOCK' })
    expect((handled[0] as ErrScheduleLock).cause).toBe(down)
    expect(log.at('error')).toEqual([])

    lock.failure = undefined
    await vi.advanceTimersByTimeAsync(Minute)

    expect(runs).toEqual([at(10, 4)])
  })

  it('logs once, with the name of the job, a failure no handler takes', async () => {
    const lock = new MemoryLock()
    const down = new Error('store down')
    const { scheduler, log } = replica(lock)
    scheduler.add('a', '* * * * *', () => {})

    lock.failure = down
    scheduler.start()
    await vi.advanceTimersByTimeAsync(Minute)

    expect(log.at('error')).toHaveLength(1)
    const { fields } = log.at('error')[0]!
    expect(fields.job).toBe('a')
    expect(fields.err).toBeInstanceOf(ErrScheduleLock)
    expect((fields.err as ErrScheduleLock).cause).toBe(down)
  })

  it.each([
    { when: 'as the run ends', hold: 0 },
    { when: 'after the run', hold: 10 * Second },
  ])('leaves the run a success when the lock cannot be given back $when', async ({ hold }) => {
    const lock = new MemoryLock()
    const { run, runs } = recording()
    const { scheduler, log } = replica(lock)
    scheduler.add('a', '0 3 1 1 *', run, { lock: { hold } })
    scheduler.start()

    lock.releaseFailure = new Error('store down')
    // A rejection nobody handles would fail the test run.
    await expect(scheduler.trigger('a')).resolves.toEqual({ executed: true })
    expect(lock.releases).toHaveLength(hold === 0 ? 1 : 0)
    await vi.advanceTimersByTimeAsync(10 * Second)

    expect(lock.releases).toEqual(['schedule:a'])
    expect(runs).toHaveLength(1)
    expect(lock.held('schedule:a')).toBe(true)
    expect(log.at('error')).toEqual([])
  })
})

describe('lock options that cannot work', () => {
  const wrong: Array<[string, JobLockOptions]> = [
    ['a negative hold', { hold: -1 }],
    ['a hold that is not a number', { hold: Number.NaN }],
    ['a ttl of 0', { ttl: 0 }],
    ['a ttl that is not a number', { ttl: Number.NaN }],
    ['a ttl without an end', { ttl: Number.POSITIVE_INFINITY }],
  ]

  it.each(wrong)('refuses %s of a job', (_, options) => {
    const { scheduler } = replica(new MemoryLock())

    expect(() => scheduler.add('a', '* * * * *', () => {}, { lock: options })).toThrow(ErrScheduleConfiguration)
    expect([...scheduler.jobs.keys()]).toEqual([])
  })

  it.each(wrong)('refuses %s of the application before it has any job', (_, options) => {
    expect(() => replica(new MemoryLock(), options)).toThrow(ErrScheduleConfiguration)
  })
})
