import { inspect } from 'node:util'

import { Day, type Duration, Hour, MAX_TIMER_DELAY, Minute, Second } from '@caffeinejs/std/duration'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { ErrorHandlers } from './error_handler.js'
import { ErrScheduleConfiguration, ErrScheduleLock, ErrScheduleUnknownJob } from './errors.js'
import type { JobLock, JobLockOptions } from './lock.js'
import { MemoryLock } from './lock.testkit.js'
import { RecordingLogger } from './log.testkit.js'
import { CaffeineScheduler, type JobFunction, type RunContext } from './scheduler.js'
import { held, recording, watch } from './scheduler.testkit.js'

const START = Date.UTC(2026, 11, 29, 10, 2)

// Run by `trigger` alone.
const NEVER_SOON = '0 3 1 1 *'

const at = (hour: number, minute: number) => Date.UTC(2026, 11, 29, hour, minute)

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: START })
})

afterEach(() => {
  vi.useRealTimers()
})

function scheduler(handlers: ErrorHandlers = new Map()): { scheduler: CaffeineScheduler; log: RecordingLogger } {
  const log = new RecordingLogger()

  return { scheduler: new CaffeineScheduler(log, handlers, 'UTC'), log }
}

describe('CaffeineScheduler planned runs', () => {
  it('runs a job each time it is due, aligned to the clock and not to the start', async () => {
    const { run, runs } = recording()
    const { scheduler: s } = scheduler()
    s.add('a', '*/5 * * * *', run)

    s.start()
    await vi.advanceTimersByTimeAsync(10 * Minute)

    expect(runs).toEqual([at(10, 5), at(10, 10)])
  })

  it('keeps the time of a run further away than a timer can wait', async () => {
    const due = START + 40 * Day
    const { run, runs } = recording()
    const { scheduler: s } = scheduler()
    s.add('a', new Date(due), run)

    s.start()
    await vi.advanceTimersByTimeAsync(Minute)
    expect(runs).toEqual([])

    vi.setSystemTime(due - Second)
    await vi.advanceTimersByTimeAsync(30 * Second)

    expect(runs).toHaveLength(1)
  })

  it('runs a late job once, however many runs were due', async () => {
    const { run, runs } = recording()
    const { scheduler: s } = scheduler()
    s.add('a', '*/5 * * * *', run)

    s.start()
    vi.setSystemTime(START + 17 * Minute)
    await vi.advanceTimersByTimeAsync(30 * Second)

    expect(runs).toHaveLength(1)
    expect(s.jobs.get('a')!.nextRun()).toEqual(new Date(at(10, 20)))
  })

  it('keeps running after the clock is set back', async () => {
    const { run, runs } = recording()
    const { scheduler: s } = scheduler()
    s.add('a', '*/5 * * * *', run)

    s.start()
    await vi.advanceTimersByTimeAsync(3 * Minute)
    expect(runs).toEqual([at(10, 5)])

    vi.setSystemTime(at(9, 1))
    await vi.advanceTimersByTimeAsync(9 * Minute)

    expect(runs).toEqual([at(10, 5), at(9, 5), at(9, 10)])
  })

  it('skips a run while the one before it is still running', async () => {
    const { run, signals, release } = held()
    const { scheduler: s } = scheduler()
    s.add('a', '* * * * *', run)

    s.start()
    await vi.advanceTimersByTimeAsync(3 * Minute)
    expect(signals).toHaveLength(1)

    release()
    await vi.advanceTimersByTimeAsync(Minute)

    expect(signals).toHaveLength(2)
    release()
  })

  it.each([
    [
      'a synchronous throw',
      (err: Error) => (): unknown => {
        throw err
      },
    ],
    ['a rejection', (err: Error) => (): unknown => Promise.reject(err)],
  ])('logs %s with the job name and goes on', async (_, failing) => {
    const err = new Error('boom')
    const fail = failing(err)
    let runs = 0
    const { scheduler: s, log } = scheduler()
    s.add('a', '* * * * *', () => {
      runs++
      return fail()
    })

    s.start()
    await vi.advanceTimersByTimeAsync(Minute)

    expect(log.at('error')).toHaveLength(1)
    expect(log.at('error')[0]!.fields.err).toBe(err)
    expect(log.at('error')[0]!.fields.job).toBe('a')

    await vi.advanceTimersByTimeAsync(Minute)

    expect(runs).toBe(2)
  })

  it('runs no more than maxRuns times, and does not count a triggered run', async () => {
    const { run, runs } = recording()
    const { scheduler: s } = scheduler()
    s.add('a', '* * * * *', run, { maxRuns: 2 })
    s.start()

    await s.trigger('a')
    await vi.advanceTimersByTimeAsync(5 * Minute)

    expect(runs).toEqual([START, at(10, 3), at(10, 4)])
  })

  it('keeps the next planned run after a triggered one', async () => {
    const { run, runs } = recording()
    const { scheduler: s } = scheduler()
    s.add('a', '*/5 * * * *', run)
    s.start()
    await vi.advanceTimersByTimeAsync(90 * Second)

    await s.trigger('a')
    await vi.advanceTimersByTimeAsync(90 * Second)

    expect(runs).toEqual([at(10, 3) + 30 * Second, at(10, 5)])
  })
})

describe('CaffeineScheduler jobs', () => {
  it('starts a job added while it is running, and one added before start() waits for it', async () => {
    const before = recording()
    const after = recording()
    const { scheduler: s } = scheduler()
    s.add('before', '* * * * *', before.run)
    await vi.advanceTimersByTimeAsync(Minute)
    expect(before.runs).toEqual([])

    s.start()
    s.add('after', '* * * * *', after.run)
    await vi.advanceTimersByTimeAsync(Minute)

    expect(before.runs).toEqual([at(10, 4)])
    expect(after.runs).toEqual([at(10, 4)])
  })

  it('refuses a name that is taken', () => {
    const { scheduler: s } = scheduler()
    const first = s.add('a', NEVER_SOON, () => {})

    let err: unknown
    try {
      s.add('a', NEVER_SOON, () => {})
    } catch (e) {
      err = e
    }

    expect(err).toBeInstanceOf(ErrScheduleConfiguration)
    expect(err).toMatchObject({ code: 'ERR_SCHEDULE_CONFIGURATION' })
    expect(s.jobs.get('a')).toBe(first)
  })

  it('refuses lock options when it has no lock, where a job may still opt out', () => {
    const { scheduler: s } = scheduler()

    for (const lock of [{ hold: Minute }, {}]) {
      expect(() => s.add('a', NEVER_SOON, () => {}, { lock })).toThrow(ErrScheduleConfiguration)
      expect([...s.jobs.keys()]).toEqual([])
    }

    s.add('a', NEVER_SOON, () => {}, { lock: false })
    expect([...s.jobs.keys()]).toEqual(['a'])
  })

  it('gives a job its context', async () => {
    const context = { region: 'eu' }
    const seen: unknown[] = []
    const { scheduler: s } = scheduler()
    s.add(
      'a',
      NEVER_SOON,
      (_, given) => {
        seen.push(given)
      },
      { context },
    )
    s.start()

    await s.trigger('a')

    expect(seen).toHaveLength(1)
    expect(seen[0]).toBe(context)
  })

  it('frees the name of a one-off job once it has run', async () => {
    const { run, runs } = recording()
    const { scheduler: s } = scheduler()
    s.add('a', new Date(START + Minute), run)
    s.start()
    await vi.advanceTimersByTimeAsync(Minute)
    expect(runs).toHaveLength(1)

    const next = s.add('a', NEVER_SOON, run)

    expect(s.jobs.get('a')).toBe(next)
  })

  it('stops a removed job and frees its name', async () => {
    const { run, runs } = recording()
    const { scheduler: s } = scheduler()
    s.add('a', '* * * * *', run)
    s.start()

    expect(s.remove('a')).toBe(true)
    expect(s.remove('a')).toBe(false)
    await vi.advanceTimersByTimeAsync(5 * Minute)

    expect(runs).toEqual([])
    expect(s.jobs.has('a')).toBe(false)
    s.add('a', NEVER_SOON, run)
    expect(s.jobs.has('a')).toBe(true)
  })

  it('leaves the run of a removed job alone, beside a new job of that name', async () => {
    const first = held()
    const { run, runs } = recording()
    const { scheduler: s } = scheduler()
    s.add('a', NEVER_SOON, first.run)
    s.start()
    const triggered = s.trigger('a')

    s.remove('a')
    s.add('a', NEVER_SOON, run)
    await expect(s.trigger('a')).resolves.toEqual({ executed: true })

    expect(runs).toHaveLength(1)
    expect(first.signals[0]!.aborted).toBe(false)

    first.release()
    await expect(triggered).resolves.toEqual({ executed: true })
  })

  it('still waits at stop for a run of a removed job', async () => {
    const running = held()
    const { scheduler: s } = scheduler()
    s.add('a', NEVER_SOON, running.run)
    s.start()
    const triggered = s.trigger('a')

    s.remove('a')
    const stopped = s.stop(10 * Second)
    const state = watch(stopped)
    await vi.advanceTimersByTimeAsync(5 * Second)
    expect(state.settled).toBe(false)

    running.release()
    await stopped
    await triggered
  })

  it('runs a paused job when triggered, and on its times once resumed', async () => {
    const { run, runs } = recording()
    const { scheduler: s } = scheduler()
    s.add('a', '* * * * *', run, { paused: true })
    s.start()
    await vi.advanceTimersByTimeAsync(2 * Minute)
    expect(runs).toEqual([])

    await expect(s.trigger('a')).resolves.toEqual({ executed: true })
    expect(runs).toHaveLength(1)

    s.jobs.get('a')!.resume()
    await vi.advanceTimersByTimeAsync(Minute)

    expect(runs).toEqual([at(10, 4), at(10, 5)])
  })

  it.each([
    ['first', 0, 1],
    ['last', 1, 0],
  ])(
    'lets a triggered run and a planned one overlap with protect off, and stop waits for both, the %s one ending first',
    async (_, early, late) => {
      const ends = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
      let runs = 0
      const { scheduler: s } = scheduler()
      s.add('a', '* * * * *', () => ends[runs++]!.promise, { protect: false })
      s.start()

      const triggered = s.trigger('a')
      await vi.advanceTimersByTimeAsync(Minute)
      expect(runs).toBe(2)

      const stopped = s.stop(Number.POSITIVE_INFINITY)
      const state = watch(stopped)
      ends[early]!.resolve()
      await vi.advanceTimersByTimeAsync(Minute)
      expect(state.settled).toBe(false)

      ends[late]!.resolve()
      await stopped
      await triggered
    },
  )

  it('calls a protect function for a planned run it skips', async () => {
    const skipped: unknown[] = []
    const running = held()
    const { scheduler: s } = scheduler()
    const job = s.add('a', '* * * * *', running.run, { protect: given => void skipped.push(given) })
    s.start()

    // A second past the skipped run: croner calls the function on a timer of its own.
    await vi.advanceTimersByTimeAsync(2 * Minute + Second)

    expect(running.signals).toHaveLength(1)
    expect(skipped).toHaveLength(1)
    expect(skipped[0]).toBe(job)
    running.release()
  })

  it('iterates over each job with its name, in the order they were added', () => {
    const { scheduler: s } = scheduler()
    const b = s.add('b', NEVER_SOON, () => {})
    const a = s.add('a', NEVER_SOON, () => {})

    expect([...s].map(([name]) => name)).toEqual(['b', 'a'])
    expect(new Map(s).get('a')).toBe(a)
    expect(new Map(s).get('b')).toBe(b)
  })

  it('names itself Scheduler when converted to a string', () => {
    const { scheduler: s } = scheduler()

    expect(String(s)).toBe('[object Scheduler]')
  })

  it('prints its state and its jobs', async () => {
    const print = (value: unknown) => inspect(value, { breakLength: Infinity })
    const { scheduler: s } = scheduler()
    const job = s.add('a', '0 3 * * *', () => {})

    expect(print(s)).toBe(`Scheduler { running: false, jobs: Map(1) { 'a' => ${print(job)} } }`)

    s.start()

    expect(print(s)).toBe(`Scheduler { running: true, jobs: Map(1) { 'a' => ${print(job)} } }`)
    expect(print(job)).toContain('running: true, busy: false')
    await s.stop(Second)
  })

  it('visits the jobs it holds as each loop begins, and all of them when the loop removes them', () => {
    const { scheduler: s } = scheduler()
    const names = () => [...s].map(([name]) => name)
    s.add('a', NEVER_SOON, () => {})
    expect(names()).toEqual(['a'])

    s.add('b', NEVER_SOON, () => {})
    s.add('c', NEVER_SOON, () => {})
    s.remove('a')
    expect(names()).toEqual(['b', 'c'])

    for (const [name] of s) {
      s.remove(name)
    }
    expect(names()).toEqual([])
  })

  it('keeps the context of a job out of everything printed during its run', async () => {
    const printed: string[] = []
    const { scheduler: s } = scheduler()
    s.add(
      'a',
      '* * * * *',
      run => {
        for (const value of [run, run.job, s, [...s], s.jobs, new Error('failed', { cause: run })]) {
          printed.push(inspect(value, { depth: Infinity, breakLength: Infinity }))
        }
      },
      { context: { token: 'secret' } },
    )
    s.start()
    await vi.advanceTimersByTimeAsync(Minute)

    expect(printed).toHaveLength(6)
    for (const text of printed) {
      expect(text.replaceAll(/\s+/g, ' ')).toMatch(/CronJob \{ name: 'a'.* running: true, busy: true \}/)
      expect(text).not.toContain('secret')
    }
  })

  it('prints the run that comes next, and changes no run by printing', async () => {
    const runs: number[] = []
    const next: string[] = []
    const { scheduler: s } = scheduler()
    const job = s.add(
      'a',
      '* * * * * *',
      () => {
        runs.push(Date.now())
        next.push(inspect(job).match(/nextRun: (\S+),/)![1]!)
      },
      { interval: 7 * Minute, startAt: new Date(at(10, 0)) },
    )
    s.start()
    for (let i = 0; i < 26; i++) {
      inspect(s)
      await vi.advanceTimersByTimeAsync(Minute)
    }

    expect(runs).toEqual([at(10, 7), at(10, 14), at(10, 21), at(10, 28)])
    expect(next.map(Date.parse)).toEqual([at(10, 14), at(10, 21), at(10, 28), at(10, 35)])
    await s.stop(Second)
  })

  it('hides its jobs past the depth asked for', () => {
    const { scheduler: s } = scheduler()
    s.add('a', NEVER_SOON, () => {})

    const print = (value: unknown, depth: number | null) => inspect(value, { depth, breakLength: Infinity })

    expect(print(s, 0)).toBe('Scheduler { running: false, jobs: [Map] }')
    expect(print({ s }, 0)).toBe('{ s: [Scheduler] }')
    expect(print({ s }, 1)).toBe('{ s: Scheduler { running: false, jobs: [Map] } }')
    expect(print({ s }, 2)).toBe("{ s: Scheduler { running: false, jobs: Map(1) { 'a' => [CronJob] } } }")
    expect(print({ s }, null)).toBe(`{ s: ${print(s, null)} }`)
    expect(print(s, null)).toContain("name: 'a'")
  })
})

describe('CaffeineScheduler trigger', () => {
  it('runs a paused job, waits for it and leaves the other jobs as they were', async () => {
    const off = held()
    const other = recording()
    const { scheduler: s } = scheduler()
    s.add('off', '* * * * *', off.run, { paused: true })
    s.add('other', '*/5 * * * *', other.run)
    s.start()

    const triggered = s.trigger('off')
    const state = watch(triggered)
    await vi.advanceTimersByTimeAsync(0)

    expect(off.signals).toHaveLength(1)
    expect(state.settled).toBe(false)

    off.release()

    await expect(triggered).resolves.toEqual({ executed: true })
    expect(s.jobs.get('other')!.nextRun()).toEqual(new Date(at(10, 5)))
  })

  it('runs nothing before start()', async () => {
    const { run, runs } = recording()
    const { scheduler: s } = scheduler()
    s.add('a', NEVER_SOON, run)

    await expect(s.trigger('a')).resolves.toEqual({ executed: false })

    expect(runs).toEqual([])
  })

  it('does not run a job that is already running', async () => {
    const running = held()
    const { scheduler: s } = scheduler()
    s.add('a', NEVER_SOON, running.run)
    s.start()

    const first = s.trigger('a')

    await expect(s.trigger('a')).resolves.toEqual({ executed: false })
    expect(running.signals).toHaveLength(1)

    running.release()
    await first
  })

  it('does not let a planned run start beside a triggered one', async () => {
    const running = held()
    const { scheduler: s } = scheduler()
    s.add('a', '* * * * *', running.run)
    s.start()

    const first = s.trigger('a')
    await vi.advanceTimersByTimeAsync(2 * Minute)
    expect(running.signals).toHaveLength(1)

    running.release()
    await first
    await vi.advanceTimersByTimeAsync(Minute)

    expect(running.signals).toHaveLength(2)
    running.release()
  })

  it('tells a job that triggers itself that it is already running', async () => {
    let inner: unknown
    let runs = 0
    const { scheduler: s } = scheduler()
    s.add('a', NEVER_SOON, async () => {
      if (++runs === 1) {
        inner = await s.trigger('a')
      }
    })
    s.start()

    await s.trigger('a')

    expect(inner).toEqual({ executed: false })
    expect(runs).toBe(1)
  })

  it('rejects each trigger with the error of its own run', async () => {
    const outer = new Error('outer')
    const inner = new Error('inner')
    let nested: Promise<unknown> | undefined
    let runs = 0
    const { scheduler: s } = scheduler()
    s.add(
      'a',
      NEVER_SOON,
      async () => {
        if (++runs === 1) {
          nested = s.trigger('a').catch((e: unknown) => e)
          throw outer
        }
        throw inner
      },
      { protect: false },
    )
    s.start()

    await expect(s.trigger('a')).rejects.toBe(outer)
    expect(await nested).toBe(inner)
  })

  it('rejects with what the job threw and logs it once', async () => {
    const err = new Error('boom')
    const { scheduler: s, log } = scheduler()
    s.add('a', NEVER_SOON, () => Promise.reject(err))
    s.start()

    await expect(s.trigger('a')).rejects.toBe(err)

    expect(log.at('error')).toHaveLength(1)
    expect(log.at('error')[0]!.fields.job).toBe('a')
  })

  it('rejects with what an async error handler rejects with, once that handler has ended', async () => {
    const thrown = new Error('handler')
    const handling = Promise.withResolvers<void>()
    const { scheduler: s, log } = scheduler(new Map([[Error, () => handling.promise]]))
    s.add('a', NEVER_SOON, () => Promise.reject(new Error('boom')))
    s.start()

    const triggered = s.trigger('a')
    const outcome = expect(triggered).rejects.toBe(thrown)
    const state = watch(triggered.catch(() => {}))
    await vi.advanceTimersByTimeAsync(Minute)
    expect(state.settled).toBe(false)

    handling.reject(thrown)
    await outcome

    expect(log.at('error')).toHaveLength(1)
    expect(log.at('error')[0]!.fields.err).toBe(thrown)
  })

  it('does not start a job whose failure is still being handled', async () => {
    const handling = Promise.withResolvers<void>()
    let runs = 0
    const { scheduler: s } = scheduler(new Map([[Error, () => handling.promise]]))
    s.add('a', '* * * * *', () => {
      if (++runs === 1) {
        throw new Error('boom')
      }
    })
    s.start()

    await vi.advanceTimersByTimeAsync(2 * Minute)
    await expect(s.trigger('a')).resolves.toEqual({ executed: false })
    expect(runs).toBe(1)

    handling.resolve()
    await vi.advanceTimersByTimeAsync(Minute)

    expect(runs).toBe(2)
  })

  it('runs a job that has no more runs planned', async () => {
    const { run, runs } = recording()
    const { scheduler: s } = scheduler()
    s.add('ended', '* * * * *', run, { stopAt: '2026-01-01T00:00:00' })
    s.start()

    await expect(s.trigger('ended')).resolves.toEqual({ executed: true })

    expect(runs).toEqual([START])
  })

  it('gives the job its name, its croner job and a signal of its own for each run', async () => {
    const seen: RunContext[] = []
    const { scheduler: s } = scheduler()
    const job = s.add('a', NEVER_SOON, run => void seen.push(run))
    s.start()

    await s.trigger('a')
    await s.trigger('a')

    expect(seen.map(run => run.name)).toEqual(['a', 'a'])
    expect(seen[0]!.job).toBe(job)
    expect(seen[0]!.signal).not.toBe(seen[1]!.signal)
  })

  it('rejects a name no job has', async () => {
    const { scheduler: s } = scheduler()
    s.add('a', NEVER_SOON, () => {})

    await expect(s.trigger('b')).rejects.toBeInstanceOf(ErrScheduleUnknownJob)
    await expect(s.trigger('b')).rejects.toMatchObject({ code: 'ERR_SCHEDULE_UNKNOWN_JOB' })
  })
})

describe('CaffeineScheduler reschedule', () => {
  it.each([
    { time: 'expression', expression: '*/5 * * * *', expected: [at(10, 5), at(10, 10)] },
    { time: 'date', expression: new Date(at(10, 7)), expected: [at(10, 7)] },
  ])('runs a job at its new $time, and no more at its old one', async ({ expression, expected }) => {
    const { run, runs } = recording()
    const { scheduler: s } = scheduler()
    const old = s.add('a', '* * * * *', run)
    s.start()

    const job = s.reschedule('a', expression)
    await vi.advanceTimersByTimeAsync(10 * Minute)

    expect(runs).toEqual(expected)
    expect(s.jobs.get('a')).toBe(job)
    expect(old.isStopped()).toBe(true)
  })

  it('waits for start() with its new time', async () => {
    const { run, runs } = recording()
    const { scheduler: s } = scheduler()
    s.add('a', '* * * * *', run)

    s.reschedule('a', '*/5 * * * *')
    await vi.advanceTimersByTimeAsync(5 * Minute)
    expect(runs).toEqual([])

    s.start()
    await vi.advanceTimersByTimeAsync(5 * Minute)

    expect(runs).toEqual([at(10, 10)])
  })

  it('reads the new expression in the timezone of the job', () => {
    const { scheduler: s } = scheduler()
    s.add('a', NEVER_SOON, () => {}, { timezone: 'Asia/Tokyo' })

    expect(s.reschedule('a', '0 12 * * *').nextRun()).toEqual(new Date(Date.UTC(2026, 11, 30, 3)))
  })

  it('keeps the context a job was added with, also when its options were used again for another job', async () => {
    const seen: string[] = []
    const record = (_: RunContext, region: string) => void seen.push(region)
    const options = { context: 'eu' }
    const { scheduler: s } = scheduler()
    s.add('first', NEVER_SOON, record, options)
    options.context = 'us'
    s.add('second', NEVER_SOON, record, options)
    s.start()

    s.reschedule('first', '0 4 1 1 *')
    await s.trigger('first')

    expect(seen).toEqual(['eu'])
  })

  it('keeps the context a job was given since it was added', async () => {
    const seen: string[] = []
    const { scheduler: s } = scheduler()
    const job = s.add('a', NEVER_SOON, (_, region) => void seen.push(region), { context: 'eu' })
    job.options.context = 'us'
    s.start()

    s.reschedule('a', '0 4 1 1 *')
    await s.trigger('a')

    expect(seen).toEqual(['us'])
  })

  it('keeps a stopAt to the millisecond, also when the date it was given as has changed since', () => {
    const stopAt = new Date(at(10, 5) + 400)
    const { scheduler: s } = scheduler()
    s.add('a', '* * * * *', () => {}, { stopAt, utcOffset: 0 })
    stopAt.setTime(at(11, 0))

    expect(s.reschedule('a', new Date(at(10, 5) + 300)).nextRun()).toEqual(new Date(at(10, 5) + 300))
    expect(s.reschedule('a', new Date(at(10, 5) + 500)).nextRun()).toBeNull()
  })

  it.each([
    { when: 'before start()', due: '* * * * *', started: false, declared: false },
    { when: 'while it was planned', due: '* * * * *', started: true, declared: false },
    { when: 'until its date had passed', due: new Date(at(10, 3)), started: true, declared: false },
    { when: 'by its options, until its date had passed', due: new Date(at(10, 3)), started: true, declared: true },
  ])('keeps a job paused $when from running until it is resumed', async ({ due, started, declared }) => {
    const { run, runs } = recording()
    const { scheduler: s } = scheduler()
    const old = s.add('a', due, run, { paused: declared })
    if (started) {
      s.start()
    }
    if (!declared) {
      old.pause()
    }
    await vi.advanceTimersByTimeAsync(2 * Minute)

    const job = s.reschedule('a', '*/5 * * * *')
    if (!started) {
      s.start()
    }
    await vi.advanceTimersByTimeAsync(10 * Minute)
    expect(runs).toEqual([])

    job.resume()
    await vi.advanceTimersByTimeAsync(Minute)

    expect(runs).toEqual([at(10, 15)])
  })

  it.each([
    { when: 'is still planned', due: '* * * * *' },
    { when: 'ran at its date and ended', due: new Date(at(10, 3)) },
  ])('runs a job declared paused and resumed since, which $when', async ({ due }) => {
    const { run, runs } = recording()
    const { scheduler: s } = scheduler()
    s.add('a', due, run, { paused: true }).resume()
    s.start()
    await vi.advanceTimersByTimeAsync(Minute)
    expect(runs).toEqual([at(10, 3)])

    s.reschedule('a', '*/5 * * * *')
    await vi.advanceTimersByTimeAsync(7 * Minute)

    expect(runs).toEqual([at(10, 3), at(10, 5), at(10, 10)])
  })

  it.each([
    { call: 'pause', paused: false, expected: [at(10, 3), at(10, 5)] },
    { call: 'resume', paused: true, expected: [] },
  ] as const)(
    'takes no notice of a $call() that failed because the job had ended',
    async ({ call, paused, expected }) => {
      const { run, runs } = recording()
      const { scheduler: s } = scheduler()
      const old = s.add('a', new Date(at(10, 3)), run, { paused })
      s.start()
      await vi.advanceTimersByTimeAsync(2 * Minute)
      expect(old[call]()).toBe(false)

      s.reschedule('a', '*/5 * * * *')
      await vi.advanceTimersByTimeAsync(Minute)

      expect(runs).toEqual(expected)
    },
  )

  it('goes on counting maxRuns', async () => {
    const { run, runs } = recording()
    const { scheduler: s } = scheduler()
    s.add('a', '* * * * *', run, { maxRuns: 3 })
    s.start()
    await vi.advanceTimersByTimeAsync(2 * Minute)

    s.reschedule('a', '*/5 * * * *')
    await vi.advanceTimersByTimeAsync(10 * Minute)
    expect(runs).toEqual([at(10, 3), at(10, 4), at(10, 5)])

    expect(s.reschedule('a', '* * * * *').nextRun()).toBeNull()
  })

  it('starts no second run beside one in progress, planned or triggered', async () => {
    const { run, signals, release } = held()
    const { scheduler: s } = scheduler()
    s.add('a', '* * * * *', run)
    s.start()
    await vi.advanceTimersByTimeAsync(Minute)
    expect(signals).toHaveLength(1)

    const job = s.reschedule('a', '*/2 * * * *')
    await vi.advanceTimersByTimeAsync(3 * Minute)
    await expect(s.trigger('a')).resolves.toEqual({ executed: false })

    expect(signals).toHaveLength(1)
    expect(signals[0]!.aborted).toBe(false)
    expect(job.isBusy()).toBe(true)

    release()
    await vi.advanceTimersByTimeAsync(2 * Minute)

    expect(signals).toHaveLength(2)
    release()
  })

  it.each([
    { first: 'newest', early: 1, late: 0 },
    { first: 'oldest', early: 0, late: 1 },
  ])('waits for every run in progress when the $first of them ends first', async ({ early, late }) => {
    const runs: number[] = []
    const ends: Array<() => void> = []
    const { scheduler: s } = scheduler()
    s.add('a', '* * * * *', () => {
      runs.push(Date.now())
      return new Promise<void>(resolve => ends.push(resolve))
    })
    s.start()
    await vi.advanceTimersByTimeAsync(Minute)
    // croner's own trigger ignores `protect`.
    void s.jobs.get('a')!.trigger()

    s.reschedule('a', '* * * * *')
    ends[early]!()
    await vi.advanceTimersByTimeAsync(Minute)
    expect(runs).toEqual([at(10, 3), at(10, 3)])

    ends[late]!()
    await vi.advanceTimersByTimeAsync(Minute)
    expect(runs).toEqual([at(10, 3), at(10, 3), at(10, 5)])
  })

  it('is not held back by a run of another job', async () => {
    const { run, runs } = recording()
    const other = held()
    const { scheduler: s } = scheduler()
    s.add('a', '*/5 * * * *', run)
    s.add('b', '* * * * *', other.run)
    s.start()
    await vi.advanceTimersByTimeAsync(Minute)
    expect(other.signals).toHaveLength(1)

    s.reschedule('a', '* * * * *')
    await vi.advanceTimersByTimeAsync(Minute)

    expect(runs).toEqual([at(10, 4)])
    other.release()
  })

  it('never overlaps a job that gives itself another time as it starts', async () => {
    const runs: number[] = []
    let running = 0
    let most = 0
    const { scheduler: s } = scheduler()
    s.add('a', '* * * * *', async () => {
      runs.push(Date.now())
      most = Math.max(most, ++running)
      s.reschedule('a', '* * * * *')
      await new Promise(resolve => setTimeout(resolve, 150 * Second))
      running--
    })

    s.start()
    await vi.advanceTimersByTimeAsync(9 * Minute)

    expect(runs).toEqual([at(10, 3), at(10, 6), at(10, 9)])
    expect(most).toBe(1)
  })

  it('goes on at its new time after the run in progress has failed', async () => {
    const runs: number[] = []
    const first = Promise.withResolvers<void>()
    const { scheduler: s } = scheduler()
    s.add('a', '* * * * *', () => {
      runs.push(Date.now())
      return runs.length === 1 ? first.promise : undefined
    })
    s.start()
    await vi.advanceTimersByTimeAsync(Minute)

    s.reschedule('a', '*/2 * * * *')
    // A rejection nobody handles would fail the test run.
    first.reject(new Error('boom'))
    await vi.advanceTimersByTimeAsync(3 * Minute)

    expect(runs).toEqual([at(10, 3), at(10, 4), at(10, 6)])
  })

  it.each([
    { when: 'before its first await', late: false },
    { when: 'after an await', late: true },
  ])('runs a one-off job again at the date it gives itself $when', async ({ late }) => {
    const runs: number[] = []
    const { scheduler: s } = scheduler()
    s.add('a', new Date(at(10, 3)), async () => {
      runs.push(Date.now())
      if (late) {
        await Promise.resolve()
      }
      if (runs.length < 3) {
        s.reschedule('a', new Date(Date.now() + 2 * Minute))
      }
    })

    s.start()
    await vi.advanceTimersByTimeAsync(10 * Minute)

    expect(runs).toEqual([at(10, 3), at(10, 5), at(10, 7)])
  })

  it('holds the lock of a run for half its new period', async () => {
    const lock = new MemoryLock()
    const s = new CaffeineScheduler(new RecordingLogger(), new Map(), 'UTC', lock)
    s.add('a', '0 * * * *', () => {})
    s.start()

    s.reschedule('a', '*/10 * * * * *')
    await vi.advanceTimersByTimeAsync(15 * Second - 1)
    expect(lock.held('schedule:a')).toBe(true)

    await vi.advanceTimersByTimeAsync(1)
    expect(lock.held('schedule:a')).toBe(false)
  })

  it.each(['nonsense', '0 0 30 2 *'])('leaves the job at its old time when given "%s"', async expression => {
    const { run, runs } = recording()
    const { scheduler: s } = scheduler()
    const job = s.add('a', '* * * * *', run)
    s.start()

    expect(() => s.reschedule('a', expression)).toThrow(ErrScheduleConfiguration)
    await vi.advanceTimersByTimeAsync(Minute)

    expect(s.jobs.get('a')).toBe(job)
    expect(runs).toEqual([at(10, 3)])
  })

  it('refuses a name no job has', () => {
    const { scheduler: s } = scheduler()
    s.add('a', NEVER_SOON, () => {})

    expect(() => s.reschedule('b', NEVER_SOON)).toThrow(ErrScheduleUnknownJob)
  })

  it('has stop wait for the run of a rescheduled job, and abort it when the time left runs short', async () => {
    const running = held({ obeys: true })
    const { scheduler: s } = scheduler()
    s.add('a', '* * * * *', running.run)
    s.start()
    await vi.advanceTimersByTimeAsync(Minute)
    s.reschedule('a', '*/2 * * * *')

    const stopped = s.stop(10 * Second)
    const state = watch(stopped)
    await vi.advanceTimersByTimeAsync(8 * Second - 1)
    expect(running.signals[0]!.aborted).toBe(false)
    expect(state.settled).toBe(false)
    await vi.advanceTimersByTimeAsync(1)

    expect(running.signals[0]!.aborted).toBe(true)
    expect(state.settled).toBe(true)
  })

  it('plans no run for a job that gives itself another time while the scheduler stops', async () => {
    const gate = Promise.withResolvers<void>()
    let runs = 0
    const { scheduler: s } = scheduler()
    s.add('a', '* * * * *', async () => {
      runs++
      await gate.promise
      s.reschedule('a', '*/10 * * * * *')
    })
    s.start()
    await vi.advanceTimersByTimeAsync(Minute)

    const stopped = s.stop(Number.POSITIVE_INFINITY)
    gate.resolve()
    await stopped

    expect(s.jobs.get('a')!.getPattern()).toBe('*/10 * * * * *')
    expect(vi.getTimerCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(5 * Minute)
    expect(runs).toBe(1)
  })

  it('leaves a triggered run its own result, and reports it once', async () => {
    const err = new Error('boom')
    const ends = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
    const outcomes: string[] = []
    let runs = 0
    const { scheduler: s } = scheduler()
    s.events.on('run', ({ outcome }) => outcomes.push(outcome))
    s.add('a', NEVER_SOON, () => ends[runs++]!.promise)
    s.start()

    const first = s.trigger('a')
    s.reschedule('a', '0 4 1 1 *')
    ends[0]!.resolve()
    await expect(first).resolves.toEqual({ executed: true })
    await vi.advanceTimersByTimeAsync(0)

    const second = s.trigger('a')
    s.reschedule('a', NEVER_SOON)
    ends[1]!.reject(err)
    await expect(second).rejects.toBe(err)

    expect(outcomes).toEqual(['executed', 'failed'])
  })

  it('keeps the interval of a job', async () => {
    const { run, runs } = recording()
    const { scheduler: s } = scheduler()
    s.add('a', '* * * * *', run, { interval: 15 * Minute })
    s.start()

    s.reschedule('a', '*/2 * * * *')
    await vi.advanceTimersByTimeAsync(40 * Minute)

    expect(runs).toEqual([at(10, 4), at(10, 20), at(10, 36)])
  })

  it('keeps a paused job paused after the triggered run it was rescheduled during', async () => {
    const { run, signals, release } = held()
    const { scheduler: s } = scheduler()
    s.add('a', '* * * * *', run, { paused: true })
    s.start()
    const triggered = s.trigger('a')

    const job = s.reschedule('a', '*/2 * * * *')
    release()
    await expect(triggered).resolves.toEqual({ executed: true })
    await vi.advanceTimersByTimeAsync(5 * Minute)
    expect(signals).toHaveLength(1)

    job.resume()
    await vi.advanceTimersByTimeAsync(2 * Minute)

    expect(signals).toHaveLength(2)
    release()
  })

  it('lets a job with protect off run beside the run it was rescheduled during', async () => {
    const { run, signals, release } = held()
    const { scheduler: s } = scheduler()
    s.add('a', '* * * * *', run, { protect: false })
    s.start()
    await vi.advanceTimersByTimeAsync(Minute)

    s.reschedule('a', '*/2 * * * *')
    await vi.advanceTimersByTimeAsync(Minute)
    expect(signals).toHaveLength(2)

    const triggered = s.trigger('a')
    expect(signals).toHaveLength(3)
    release()
    await expect(triggered).resolves.toEqual({ executed: true })
  })

  it('goes on at its new time after a run that waited for its lock and did not get it', async () => {
    const lock = new MemoryLock()
    const other = await lock.tryAcquire('schedule:a', {})
    const gate = Promise.withResolvers<void>()
    lock.gate = gate.promise
    const { run, runs } = recording()
    const s = new CaffeineScheduler(new RecordingLogger(), new Map(), 'UTC', lock, { hold: 0 })
    s.add('a', '* * * * *', run)
    s.start()
    await vi.advanceTimersByTimeAsync(Minute)

    s.reschedule('a', '*/10 * * * * *')
    await vi.advanceTimersByTimeAsync(10 * Second)
    expect(lock.attempts).toHaveLength(2)
    gate.resolve()
    await vi.advanceTimersByTimeAsync(0)
    await other!.release()
    await vi.advanceTimersByTimeAsync(10 * Second)

    expect(runs).toEqual([at(10, 3) + 20 * Second])
  })
})

describe('CaffeineScheduler stop', () => {
  /** A started scheduler with one job per entry, each triggered. */
  function triggered(jobs: Record<string, JobFunction>) {
    const made = scheduler()
    for (const [name, run] of Object.entries(jobs)) {
      made.scheduler.add(name, NEVER_SOON, run)
    }
    made.scheduler.start()
    for (const name of Object.keys(jobs)) {
      void made.scheduler.trigger(name)
    }

    return made
  }

  it('waits for a running job and does not abort it when it ends in time', async () => {
    const running = held()
    const { scheduler: s } = triggered({ a: running.run })

    const stopped = s.stop(10 * Second)
    const state = watch(stopped)
    await vi.advanceTimersByTimeAsync(5 * Second)
    expect(state.settled).toBe(false)

    running.release()
    await stopped

    expect(running.signals[0]!.aborted).toBe(false)
  })

  it('aborts a job 2 seconds before the time left runs out, and resolves once it answers', async () => {
    const running = held({ obeys: true })
    const { scheduler: s } = triggered({ a: running.run })

    const stopped = s.stop(10 * Second)
    const state = watch(stopped)
    await vi.advanceTimersByTimeAsync(8 * Second - 1)
    expect(running.signals[0]!.aborted).toBe(false)
    expect(state.settled).toBe(false)

    await vi.advanceTimersByTimeAsync(1)

    expect(running.signals[0]!.aborted).toBe(true)
    expect(state.settled).toBe(true)
  })

  it.each<Duration>([0, Second])(
    'aborts at once with %d ms left, and still gives a job 2 seconds to answer',
    async timeLeft => {
      const deaf = held()
      const { scheduler: s } = triggered({ a: deaf.run })

      const stopped = s.stop(timeLeft)
      const state = watch(stopped)
      await vi.advanceTimersByTimeAsync(0)
      expect(deaf.signals[0]!.aborted).toBe(true)

      await vi.advanceTimersByTimeAsync(2 * Second - 1)
      expect(state.settled).toBe(false)

      await vi.advanceTimersByTimeAsync(1)

      expect(state.settled).toBe(true)
      deaf.release()
    },
  )

  it('resolves when the abort makes a job fail, and logs that failure', async () => {
    let reason: unknown
    const { scheduler: s, log } = scheduler()
    s.add(
      'a',
      '* * * * *',
      ({ signal }) =>
        new Promise((_, reject) => {
          signal.addEventListener('abort', () => {
            reason = signal.reason
            reject(signal.reason)
          })
        }),
    )
    s.start()
    await vi.advanceTimersByTimeAsync(Minute)

    const stopped = s.stop(10 * Second)
    await vi.advanceTimersByTimeAsync(8 * Second)

    await expect(stopped).resolves.toBeUndefined()
    expect(log.at('error')).toHaveLength(1)
    expect(log.at('error')[0]!.fields.err).toBe(reason)
  })

  it('waits for the error handler of an aborted job, for the 2 seconds it has', async () => {
    const handling = Promise.withResolvers<void>()
    const aborted: boolean[] = []
    const handler = (run: RunContext) => {
      aborted.push(run.signal.aborted)
      return handling.promise
    }
    const { scheduler: s } = scheduler(new Map([[Error, handler]]))
    s.add(
      'a',
      NEVER_SOON,
      ({ signal }) =>
        new Promise((_, reject) => {
          signal.addEventListener('abort', () => reject(new Error('cut short')))
        }),
    )
    s.start()
    const failed = expect(s.trigger('a')).rejects.toBeInstanceOf(Error)

    const stopped = s.stop(10 * Second)
    const state = watch(stopped)
    await vi.advanceTimersByTimeAsync(9 * Second)
    expect(aborted).toEqual([true])
    expect(state.settled).toBe(false)

    handling.resolve()
    await stopped
    await failed
  })

  it('leaves no timer that would keep the process alive', async () => {
    const { scheduler: s } = scheduler()
    s.add('a', '* * * * *', () => {})
    s.add('b', '0 * * * *', () => {})
    s.start()

    await s.stop(10 * Second)

    expect(vi.getTimerCount()).toBe(0)
  })

  it('leaves behind a job that ignores its signal, naming it alone', async () => {
    const deaf = held()
    const quick = held({ obeys: true })
    const { scheduler: s, log } = triggered({ deaf: deaf.run, quick: quick.run })

    const stopped = s.stop(10 * Second)
    const state = watch(stopped)
    await vi.advanceTimersByTimeAsync(10 * Second - 1)
    expect(state.settled).toBe(false)

    await vi.advanceTimersByTimeAsync(1)

    expect(state.settled).toBe(true)
    expect(log.at('warn').at(-1)!.fields.jobs).toEqual(['deaf'])
    deaf.release()
  })

  it('names a job removed while it runs', async () => {
    const deaf = held()
    const { scheduler: s, log } = triggered({ gone: deaf.run })
    s.remove('gone')

    const stopped = s.stop(10 * Second)
    await vi.advanceTimersByTimeAsync(10 * Second)
    await stopped

    expect(log.at('warn').map(({ fields }) => fields.jobs)).toEqual([['gone'], ['gone']])
    deaf.release()
  })

  it('waits without aborting when there is no time limit, however long it takes', async () => {
    const running = held()
    const { scheduler: s } = triggered({ a: running.run })

    const stopped = s.stop(Number.POSITIVE_INFINITY)
    const state = watch(stopped)
    await vi.advanceTimersByTimeAsync(MAX_TIMER_DELAY + Hour)

    expect(state.settled).toBe(false)
    expect(running.signals[0]!.aborted).toBe(false)

    running.release()
    await stopped
  })

  it('runs no job after it', async () => {
    const { run, runs } = recording()
    const { scheduler: s } = scheduler()
    s.add('a', '* * * * *', run)
    s.start()

    await s.stop(Second)
    await vi.advanceTimersByTimeAsync(5 * Minute)

    await expect(s.trigger('a')).resolves.toEqual({ executed: false })
    expect(runs).toEqual([])
  })
})

describe('CaffeineScheduler trigger with a lock', () => {
  function replica(lock: MemoryLock, defaults?: JobLockOptions): CaffeineScheduler {
    return new CaffeineScheduler(new RecordingLogger(), new Map(), 'UTC', lock, defaults)
  }

  it('runs nothing while another replica runs the job, and runs it once the lock is free', async () => {
    const lock = new MemoryLock()
    const first = held()
    const second = recording()
    const one = replica(lock, { hold: 0 })
    const two = replica(lock, { hold: 0 })
    one.add('a', NEVER_SOON, first.run)
    two.add('a', NEVER_SOON, second.run)
    one.start()
    two.start()

    const running = one.trigger('a')
    await expect(two.trigger('a')).resolves.toEqual({ executed: false })
    expect(second.runs).toEqual([])

    first.release()
    await expect(running).resolves.toEqual({ executed: true })
    await expect(two.trigger('a')).resolves.toEqual({ executed: true })
    expect(second.runs).toHaveLength(1)
  })

  it('rejects when the lock service fails, and does not run the job', async () => {
    const lock = new MemoryLock()
    const { run, runs } = recording()
    const s = replica(lock)
    s.add('a', NEVER_SOON, run)
    s.start()

    lock.failure = new Error('store down')
    const error: unknown = await s.trigger('a').catch((e: unknown) => e)

    expect(error).toBeInstanceOf(ErrScheduleLock)
    expect((error as ErrScheduleLock).cause).toBe(lock.failure)
    expect(runs).toEqual([])
  })

  it.each([
    { hold: undefined, planned: [at(10, 5)] },
    { hold: 30 * Second, planned: [] },
  ])(
    '10 seconds before a planned run, with a hold of $hold, leaves $planned.length of it',
    async ({ hold, planned }) => {
      const { run, runs } = recording()
      const lock = new MemoryLock()
      const s = replica(lock, { hold })
      s.add('a', '*/5 * * * *', run)
      s.start()

      await vi.advanceTimersByTimeAsync(2 * Minute + 50 * Second)
      await s.trigger('a')
      // By default, half the time to the planned run.
      await vi.advanceTimersByTimeAsync(5 * Second - 1)
      expect(lock.held('schedule:a')).toBe(true)
      await vi.advanceTimersByTimeAsync(1)
      expect(lock.held('schedule:a')).toBe(hold !== undefined)
      await vi.advanceTimersByTimeAsync(5 * Second)

      expect(runs).toEqual([at(10, 5) - 10 * Second, ...planned])
    },
  )

  it('has stop wait for a run that is waiting for its lock, and then for its work', async () => {
    const lock = new MemoryLock()
    const gate = Promise.withResolvers<void>()
    lock.gate = gate.promise
    const { run, signals, release } = held()
    const s = replica(lock)
    s.add('a', NEVER_SOON, run)
    s.start()
    const running = s.trigger('a')

    const stopping = s.stop(10 * Second)
    const state = watch(stopping)
    await vi.advanceTimersByTimeAsync(Second)
    expect(signals).toHaveLength(0)
    expect(state.settled).toBe(false)

    gate.resolve()
    await vi.advanceTimersByTimeAsync(Second)
    expect(signals).toHaveLength(1)
    expect(state.settled).toBe(false)

    release()
    await stopping
    await expect(running).resolves.toEqual({ executed: true })
  })

  it('does not let a job overlap itself, even with protect off', async () => {
    const { run, signals, release } = held()
    const lock = new MemoryLock()
    const s = replica(lock)
    s.add('a', NEVER_SOON, run, { protect: false })
    s.start()

    const running = s.trigger('a')
    await expect(s.trigger('a')).resolves.toEqual({ executed: false })
    expect(lock.attempts).toHaveLength(2)
    expect(signals).toHaveLength(1)

    release()
    await expect(running).resolves.toEqual({ executed: true })
  })

  it('resolves only once the lock is given back', async () => {
    const lock = new MemoryLock()
    const gate = Promise.withResolvers<void>()
    lock.releaseGate = gate.promise
    const s = replica(lock, { hold: 0 })
    s.add('a', NEVER_SOON, () => {})
    s.start()

    const running = s.trigger('a')
    const state = watch(running)
    await vi.advanceTimersByTimeAsync(0)
    expect(state.settled).toBe(false)

    gate.resolve()
    await expect(running).resolves.toEqual({ executed: true })
    expect(lock.held('schedule:a')).toBe(false)
  })
})

describe('CaffeineScheduler fencing token', () => {
  it('is that of the lock, for the job and for the handler of its failure', async () => {
    const tokens: Array<number | undefined> = []
    const handlers: ErrorHandlers = new Map([[Error, run => void tokens.push(run.fencingToken)]])
    const s = new CaffeineScheduler(new RecordingLogger(), handlers, 'UTC', new MemoryLock())
    s.add('a', '* * * * *', run => {
      tokens.push(run.fencingToken)
      throw new Error('boom')
    })

    s.start()
    await vi.advanceTimersByTimeAsync(2 * Minute)

    expect(tokens).toEqual([1, 1, 2, 2])
  })

  it('stays that of its own lock after another run has taken the key', async () => {
    const lock = new MemoryLock()
    const tokens: Array<[by: string, token: number | undefined]> = []
    const handlers: ErrorHandlers = new Map([[Error, run => void tokens.push(['handler', run.fencingToken])]])
    const s = new CaffeineScheduler(new RecordingLogger(), handlers, 'UTC', lock)
    const started = Promise.withResolvers<void>()
    const late = Promise.withResolvers<void>()
    let runs = 0
    const job: JobFunction = async run => {
      if (++runs === 1) {
        started.resolve()
        await late.promise
        tokens.push(['late', run.fencingToken])
        throw new Error('refused')
      }
      tokens.push(['newer', run.fencingToken])
    }
    s.add('a', NEVER_SOON, job, { protect: false })
    s.start()

    const first = expect(s.trigger('a')).rejects.toBeInstanceOf(Error)
    await started.promise
    lock.lose('schedule:a', new Error('lost'))
    await s.trigger('a')
    late.resolve()
    await first

    expect(tokens).toEqual([
      ['newer', 2],
      ['late', 1],
      ['handler', 1],
    ])
  })

  it('is absent for the handler of a run that could not take its lock, whatever the run before had', async () => {
    const lock = new MemoryLock()
    const tokens: Array<number | undefined> = []
    const handlers: ErrorHandlers = new Map([[ErrScheduleLock, run => void tokens.push(run.fencingToken)]])
    const s = new CaffeineScheduler(new RecordingLogger(), handlers, 'UTC', lock)
    s.add('a', '* * * * *', run => void tokens.push(run.fencingToken))

    s.start()
    await vi.advanceTimersByTimeAsync(Minute)
    lock.failure = new Error('store down')
    await vi.advanceTimersByTimeAsync(Minute)

    expect(tokens).toEqual([1, undefined])
  })

  const tokenless: JobLock = {
    tryAcquire: async () => ({ signal: new AbortController().signal, release: async () => {} }),
  }

  it.each([
    { when: 'the job takes no lock', lock: new MemoryLock(), own: false as const },
    { when: 'the lock service has none', lock: tokenless, own: undefined },
  ])('is absent when $when', async ({ lock, own }) => {
    const tokens: Array<number | undefined> = []
    const s = new CaffeineScheduler(new RecordingLogger(), new Map(), 'UTC', lock)
    s.add('a', '* * * * *', run => void tokens.push(run.fencingToken), { lock: own })

    s.start()
    await vi.advanceTimersByTimeAsync(Minute)

    expect(tokens).toEqual([undefined])
  })
})
