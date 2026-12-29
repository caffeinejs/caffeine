import { Day, type Duration, Hour, MAX_TIMER_DELAY, Minute, Second } from '@caffeinejs/std/duration'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ErrScheduleUnknownJob } from './errors.js'
import { RecordingLogger } from './log.testkit.js'
import { CaffeineScheduler, type Job, type ScheduledRun } from './scheduler.js'

const START = Date.UTC(2026, 11, 29, 10, 2)

const every = (step: number) => (after: number) => (Math.floor(after / step) + 1) * step

const at = (hour: number, minute: number) => Date.UTC(2026, 11, 29, hour, minute)

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: START })
})

afterEach(() => {
  vi.useRealTimers()
})

function scheduler(...jobs: Job[]): { scheduler: CaffeineScheduler; log: RecordingLogger } {
  const log = new RecordingLogger()

  return { scheduler: new CaffeineScheduler(jobs, log), log }
}

/** A job that records the time of each run. */
function recording(name: string, next?: Job['next']): { job: Job; runs: number[] } {
  const runs: number[] = []

  return { runs, job: { name, next, run: () => runs.push(Date.now()) } }
}

/** A job that stays running until `release()`, or until it is aborted when `obeys` is set. */
function held(name: string, options: { next?: Job['next']; obeys?: boolean } = {}) {
  const signals: AbortSignal[] = []
  const releases: Array<() => void> = []
  const job: Job = {
    name,
    next: options.next,
    run: ({ signal }: ScheduledRun) =>
      new Promise<void>(resolve => {
        signals.push(signal)
        releases.push(resolve)
        if (options.obeys === true) {
          signal.addEventListener('abort', () => resolve())
        }
      }),
  }

  return {
    job,
    signals,
    release: () => {
      for (const release of releases.splice(0)) {
        release()
      }
    },
  }
}

/** Whether `promise` has settled by now. */
function watch(promise: Promise<unknown>): { settled: boolean } {
  const state = { settled: false }
  void promise.finally(() => {
    state.settled = true
  })

  return state
}

describe('CaffeineScheduler planned runs', () => {
  it('runs a job each time it is due, aligned to the clock and not to the start', async () => {
    const { job, runs } = recording('a', every(5 * Minute))
    const { scheduler: s } = scheduler(job)

    s.start()
    await vi.advanceTimersByTimeAsync(10 * Minute)

    expect(runs).toEqual([at(10, 5), at(10, 10)])
  })

  it('keeps the time of a run further away than a timer can wait', async () => {
    const due = START + 40 * Day
    const { job, runs } = recording('a', after => (after < due ? due : undefined))
    const { scheduler: s } = scheduler(job)

    s.start()
    await vi.advanceTimersByTimeAsync(Minute)
    expect(runs).toEqual([])

    vi.setSystemTime(due - Second)
    await vi.advanceTimersByTimeAsync(30 * Second)

    expect(runs).toHaveLength(1)
  })

  it('runs a late job once, however many runs were due', async () => {
    const { job, runs } = recording('a', every(5 * Minute))
    const { scheduler: s } = scheduler(job)

    s.start()
    vi.setSystemTime(START + 17 * Minute)
    await vi.advanceTimersByTimeAsync(30 * Second)

    expect(runs).toHaveLength(1)
    expect(s.jobs()[0]!.nextRun).toEqual(new Date(at(10, 20)))
  })

  it('does not run twice when the clock is set back', async () => {
    const { job, runs } = recording('a', every(5 * Minute))
    const { scheduler: s } = scheduler(job)

    s.start()
    await vi.advanceTimersByTimeAsync(3 * Minute)
    expect(runs).toHaveLength(1)

    vi.setSystemTime(at(10, 4))
    await vi.advanceTimersByTimeAsync(60 * Second)

    expect(runs).toHaveLength(1)
  })

  it('skips a run while the one before it is still running', async () => {
    const { job, signals, release } = held('a', { next: every(Minute) })
    const { scheduler: s } = scheduler(job)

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
    const { scheduler: s, log } = scheduler({
      name: 'a',
      next: every(Minute),
      run: () => {
        runs++
        return fail()
      },
    })

    s.start()
    await vi.advanceTimersByTimeAsync(Minute)

    expect(log.at('error')).toHaveLength(1)
    expect(log.at('error')[0]!.fields.err).toBe(err)
    expect(log.at('error')[0]!.fields.job).toBe('a')

    await vi.advanceTimersByTimeAsync(Minute)

    expect(runs).toBe(2)
  })

  it('stops planning after the last date', async () => {
    const due = START + Minute
    const { job, runs } = recording('a', after => (after < due ? due : undefined))
    const { scheduler: s } = scheduler(job)

    s.start()
    await vi.advanceTimersByTimeAsync(Hour)

    expect(runs).toEqual([due])
    expect(s.jobs()).toEqual([{ name: 'a', nextRun: undefined }])
  })

  it('lists a next run only between start and stop', async () => {
    const { job } = recording('a', every(5 * Minute))
    const { scheduler: s } = scheduler(job)

    expect(s.jobs()).toEqual([{ name: 'a', nextRun: undefined }])

    s.start()
    expect(s.jobs()).toEqual([{ name: 'a', nextRun: new Date(at(10, 5)) }])

    await s.stop(Second)
    expect(s.jobs()).toEqual([{ name: 'a', nextRun: undefined }])
  })
})

describe('CaffeineScheduler trigger', () => {
  it('runs a job that is turned off, waits for it and leaves the other jobs as they were', async () => {
    const off = held('off')
    const other = recording('other', every(5 * Minute))
    const { scheduler: s } = scheduler(off.job, other.job)
    s.start()

    const triggered = s.trigger('off')
    const state = watch(triggered)
    await vi.advanceTimersByTimeAsync(0)

    expect(off.signals).toHaveLength(1)
    expect(state.settled).toBe(false)

    off.release()

    await expect(triggered).resolves.toEqual({ executed: true })
    expect(s.jobs()[1]!.nextRun).toEqual(new Date(at(10, 5)))
  })

  it('does not run a job that is already running', async () => {
    const running = held('a')
    const { scheduler: s } = scheduler(running.job)

    const first = s.trigger('a')

    await expect(s.trigger('a')).resolves.toEqual({ executed: false })
    expect(running.signals).toHaveLength(1)

    running.release()
    await first
  })

  it('tells a job that triggers itself that it is already running', async () => {
    let inner: unknown
    let runs = 0
    const { scheduler: s } = scheduler({
      name: 'a',
      run: async () => {
        if (++runs === 1) {
          inner = await s.trigger('a')
        }
      },
    })

    await s.trigger('a')

    expect(inner).toEqual({ executed: false })
    expect(runs).toBe(1)
  })

  it('rejects with what the job threw and logs it once', async () => {
    const err = new Error('boom')
    const { scheduler: s, log } = scheduler({ name: 'a', run: () => Promise.reject(err) })

    await expect(s.trigger('a')).rejects.toBe(err)

    expect(log.at('error')).toHaveLength(1)
    expect(log.at('error')[0]!.fields.job).toBe('a')
  })

  it('rejects a name no job has', async () => {
    const { scheduler: s } = scheduler(recording('a').job)

    await expect(s.trigger('b')).rejects.toBeInstanceOf(ErrScheduleUnknownJob)
    await expect(s.trigger('b')).rejects.toMatchObject({ code: 'ERR_SCHEDULE_UNKNOWN_JOB' })
  })
})

describe('CaffeineScheduler stop', () => {
  it('waits for a running job and does not abort it when it ends in time', async () => {
    const running = held('a')
    const { scheduler: s } = scheduler(running.job)
    void s.trigger('a')

    const stopped = s.stop(10 * Second)
    const state = watch(stopped)
    await vi.advanceTimersByTimeAsync(5 * Second)
    expect(state.settled).toBe(false)

    running.release()
    await stopped

    expect(running.signals[0]!.aborted).toBe(false)
  })

  it('aborts a job 2 seconds before the time left runs out, and resolves once it answers', async () => {
    const running = held('a', { obeys: true })
    const { scheduler: s } = scheduler(running.job)
    void s.trigger('a')

    const stopped = s.stop(10 * Second)
    const state = watch(stopped)
    await vi.advanceTimersByTimeAsync(8 * Second - 1)
    expect(running.signals[0]!.aborted).toBe(false)
    expect(state.settled).toBe(false)

    await vi.advanceTimersByTimeAsync(1)

    expect(running.signals[0]!.aborted).toBe(true)
    expect(state.settled).toBe(true)
  })

  it.each([0, Second])('aborts at once with %d ms left, and still gives a job 2 seconds to answer', async timeLeft => {
    const deaf = held('a')
    const { scheduler: s } = scheduler(deaf.job)
    void s.trigger('a')

    const stopped = s.stop(timeLeft)
    const state = watch(stopped)
    await vi.advanceTimersByTimeAsync(0)
    expect(deaf.signals[0]!.aborted).toBe(true)

    await vi.advanceTimersByTimeAsync(2 * Second - 1)
    expect(state.settled).toBe(false)

    await vi.advanceTimersByTimeAsync(1)

    expect(state.settled).toBe(true)
    deaf.release()
  })

  it('resolves when the abort makes a job fail, and logs that failure', async () => {
    let reason: unknown
    const { scheduler: s, log } = scheduler({
      name: 'a',
      next: every(Minute),
      run: ({ signal }) =>
        new Promise((_, reject) => {
          signal.addEventListener('abort', () => {
            reason = signal.reason
            reject(signal.reason)
          })
        }),
    })
    s.start()
    await vi.advanceTimersByTimeAsync(Minute)

    const stopped = s.stop(10 * Second)
    await vi.advanceTimersByTimeAsync(8 * Second)

    await expect(stopped).resolves.toBeUndefined()
    expect(log.at('error')).toHaveLength(1)
    expect(log.at('error')[0]!.fields.err).toBe(reason)
  })

  it('leaves no timer that would keep the process alive', async () => {
    const { scheduler: s } = scheduler(recording('a', every(Minute)).job, recording('b', every(Hour)).job)
    s.start()

    await s.stop(10 * Second)

    expect(vi.getTimerCount()).toBe(0)
  })

  it('leaves behind a job that ignores its signal, naming it alone', async () => {
    const deaf = held('deaf')
    const quick = held('quick', { obeys: true })
    const { scheduler: s, log } = scheduler(deaf.job, quick.job)
    void s.trigger('deaf')
    void s.trigger('quick')

    const stopped = s.stop(10 * Second)
    const state = watch(stopped)
    await vi.advanceTimersByTimeAsync(10 * Second - 1)
    expect(state.settled).toBe(false)

    await vi.advanceTimersByTimeAsync(1)

    expect(state.settled).toBe(true)
    expect(log.at('warn').at(-1)!.fields.jobs).toEqual(['deaf'])
    deaf.release()
  })

  it('waits without aborting when there is no time limit, however long it takes', async () => {
    const running = held('a')
    const { scheduler: s } = scheduler(running.job)
    void s.trigger('a')

    const stopped = s.stop(Number.POSITIVE_INFINITY)
    const state = watch(stopped)
    await vi.advanceTimersByTimeAsync(MAX_TIMER_DELAY + Hour)

    expect(state.settled).toBe(false)
    expect(running.signals[0]!.aborted).toBe(false)

    running.release()
    await stopped
  })

  it('runs no job after it', async () => {
    const { job, runs } = recording('a', every(Minute))
    const { scheduler: s } = scheduler(job)
    s.start()

    await s.stop(Second)
    await vi.advanceTimersByTimeAsync(5 * Minute)

    await expect(s.trigger('a')).resolves.toEqual({ executed: false })
    expect(runs).toEqual([])
  })
})
