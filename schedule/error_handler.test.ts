import { createApplication } from '@caffeinejs/application'
import { type Ctor, Injectable, Named, Profile, token } from '@caffeinejs/di'
import { Second } from '@caffeinejs/std/duration'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { Cron, ScheduledJobs } from './decorators.js'
import { JobErrorHandler, type JobErrorHandlerRef, OnJobError, UseJobErrorHandler } from './error_handler.js'
import { ErrScheduleConfiguration } from './errors.js'
import { Schedule, type ScheduleConfigurer } from './feature.js'
import { RecordingLogger } from './log.testkit.js'
import { type ScheduledRun, Scheduler } from './scheduler.js'

// Run by `trigger` alone.
const NEVER_SOON = '0 3 1 1 *'

class ErrBase extends Error {
  readonly base = true
}

class ErrSub extends ErrBase {
  readonly sub = true
}

class ErrOther extends Error {
  readonly other = true
}

const opened: Array<() => Promise<unknown>> = []

afterEach(async () => {
  vi.useRealTimers()

  for (const close of opened.splice(0)) {
    await close()
  }
})

async function boot(profile: string, configure?: ScheduleConfigurer) {
  const log = new RecordingLogger()
  const app = createApplication({ profiles: [profile], logger: log })
    .install(Schedule(configure))
    .shutdown(s =>
      s
        .drainDelay(0)
        .signals(false)
        .shutdownTimeout(10 * Second),
    )
  opened.push(() => app.close())
  await app.bootstrap()

  return { app, log, scheduler: app.container.get(Scheduler) }
}

/** A shared handler of `errors`, which records `label` and what it was given. */
function shared(profile: string, errors: Ctor<Error>, label: string, ran: Array<[string, unknown]>) {
  @JobErrorHandler(errors)
  @Profile(profile)
  class Shared {
    handle(_run: ScheduledRun, error: Error): void {
      ran.push([label, error])
    }
  }

  return Shared
}

describe('error handlers order', () => {
  type Places = Partial<Record<'job' | 'own' | 'class' | 'application', Ctor<Error>>>

  // The first place has a handler for `Error`, and every later one a handler for the exact class.
  it.each<[string, Places, string | undefined]>([
    ['takes the handler attached to the job', { job: Error, own: ErrSub, class: ErrSub, application: ErrSub }, 'job'],
    ['takes the handler of the class itself', { own: Error, class: ErrSub, application: ErrSub }, 'own'],
    ['takes the handler attached to the class', { class: Error, application: ErrSub }, 'class'],
    ['takes the handler of the application', { application: Error }, 'application'],
    [
      'none, so the failure is logged',
      { job: ErrOther, own: ErrOther, class: ErrOther, application: ErrOther },
      undefined,
    ],
  ])('%s', async (title, places, expected) => {
    const profile = `order-${title}`
    const ran: Array<[string, unknown]> = []
    const err = new ErrSub('boom')
    const attached = (place: 'job' | 'class') =>
      places[place] === undefined ? [] : [shared(profile, places[place], place, ran)]
    const global = places.application === undefined ? [] : [shared(profile, places.application, 'application', ran)]
    // A class no job throws stands for a place without a handler.
    class ErrUnused extends Error {
      readonly unused = true
    }

    @UseJobErrorHandler(...attached('class'))
    @ScheduledJobs()
    @Profile(profile)
    class Jobs {
      @UseJobErrorHandler(...attached('job'))
      @Cron('a', NEVER_SOON)
      run(): void {
        throw err
      }

      @OnJobError(places.own ?? ErrUnused)
      failed(_run: ScheduledRun, error: Error): void {
        ran.push(['own', error])
      }
    }
    void Jobs

    const { app, log, scheduler } = await boot(profile, s => s.errorHandlers(...global))
    await app.run()

    await expect(scheduler.trigger('a')).rejects.toBe(err)

    expect(ran.map(([label]) => label)).toEqual(expected === undefined ? [] : [expected])
    expect(log.at('error')).toHaveLength(expected === undefined ? 1 : 0)
  })

  it('takes the handler of the nearest class within a place, and handles a subclass', async () => {
    const ran: Array<[string, unknown]> = []
    const far = shared('nearest-shared', Error, 'far', ran)
    const near = shared('nearest-shared', ErrBase, 'near', ran)
    const own: string[] = []
    const err = new ErrSub('boom')

    @ScheduledJobs()
    @Profile('nearest-shared')
    class Jobs {
      @Cron('a', NEVER_SOON)
      run(): void {
        throw err
      }
    }
    void Jobs

    @ScheduledJobs()
    @Profile('nearest-own')
    class Owned {
      @Cron('a', NEVER_SOON)
      run(): void {
        throw err
      }

      @OnJobError(Error)
      any(): void {
        own.push('any')
      }

      @OnJobError(ErrBase)
      base(): void {
        own.push('base')
      }
    }
    void Owned

    const first = await boot('nearest-shared', s => s.errorHandlers(far, near))
    await first.app.run()
    await expect(first.scheduler.trigger('a')).rejects.toBe(err)

    const second = await boot('nearest-own')
    await second.app.run()
    await expect(second.scheduler.trigger('a')).rejects.toBe(err)

    expect(ran.map(([label]) => label)).toEqual(['near'])
    expect(ran[0]![1]).toBe(err)
    expect(own).toEqual(['base'])
  })
})

describe('error handlers outcome', () => {
  it('keeps a failure out of the log when its handler returns, and fails the run with it', async () => {
    const err = new ErrBase('boom')
    const seen: unknown[] = []

    @ScheduledJobs()
    @Profile('returns')
    class Jobs {
      @Cron('a', NEVER_SOON)
      run(): void {
        throw err
      }

      @OnJobError(ErrBase)
      failed(_run: ScheduledRun, error: ErrBase): void {
        seen.push(error)
      }
    }
    void Jobs

    const { app, log, scheduler } = await boot('returns')
    await app.run()

    await expect(scheduler.trigger('a')).rejects.toBe(err)

    expect(seen).toHaveLength(1)
    expect(seen[0]).toBe(err)
    expect(log.at('error')).toHaveLength(0)
  })

  it('goes on with the planned runs after a handled failure', async () => {
    let runs = 0
    let handled = 0

    @ScheduledJobs()
    @Profile('planned')
    class Jobs {
      @Cron('a', '* * * * * *')
      run(): void {
        runs++
        throw new ErrBase('boom')
      }

      @OnJobError(ErrBase)
      failed(): void {
        handled++
      }
    }
    void Jobs

    const { app } = await boot('planned')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: Date.UTC(2026, 11, 29, 10, 0) })
    await app.run()
    await vi.advanceTimersByTimeAsync(2 * Second)

    expect(runs).toBe(2)
    expect(handled).toBe(2)
  })

  it('gives what the handler of a job throws to the handlers of the application', async () => {
    const wrapped = new ErrOther('wrapped')
    const ran: Array<[string, unknown]> = []
    const global = shared('wraps', ErrOther, 'application', ran)

    @ScheduledJobs()
    @Profile('wraps')
    class Jobs {
      @Cron('a', NEVER_SOON)
      run(): void {
        throw new ErrBase('boom')
      }

      @OnJobError(ErrBase)
      failed(): void {
        throw wrapped
      }
    }
    void Jobs

    const { app, log, scheduler } = await boot('wraps', s => s.errorHandlers(global))
    await app.run()

    await expect(scheduler.trigger('a')).rejects.toBe(wrapped)

    expect(ran).toHaveLength(1)
    expect(ran[0]![1]).toBe(wrapped)
    expect(log.at('error')).toHaveLength(0)
  })

  it('logs once what the handler of a job throws when nothing else takes it', async () => {
    const wrapped = new ErrOther('wrapped')

    @ScheduledJobs()
    @Profile('wraps-alone')
    class Jobs {
      @Cron('a', NEVER_SOON)
      run(): void {
        throw new ErrBase('boom')
      }

      @OnJobError(ErrBase)
      failed(): void {
        throw wrapped
      }
    }
    void Jobs

    const { app, log, scheduler } = await boot('wraps-alone')
    await app.run()

    await expect(scheduler.trigger('a')).rejects.toBe(wrapped)

    expect(log.at('error')).toHaveLength(1)
    expect(log.at('error')[0]!.fields.err).toBe(wrapped)
    expect(log.at('error')[0]!.fields.job).toBe('a')
  })

  it('logs once what the handler of the application throws, and fails the run with it', async () => {
    const thrown = new ErrOther('handler')

    @JobErrorHandler(ErrBase)
    @Profile('global-throws')
    class Failing {
      handle(): void {
        throw thrown
      }
    }

    @ScheduledJobs()
    @Profile('global-throws')
    class Jobs {
      @Cron('a', NEVER_SOON)
      run(): void {
        throw new ErrBase('boom')
      }
    }
    void Jobs

    const { app, log, scheduler } = await boot('global-throws', s => s.errorHandlers(Failing))
    await app.run()

    await expect(scheduler.trigger('a')).rejects.toBe(thrown)

    expect(log.at('error')).toHaveLength(1)
    expect(log.at('error')[0]!.fields.err).toBe(thrown)
  })

  it('builds a shared handler with its dependencies, finds it by name and gives it the run', async () => {
    @Injectable()
    @Profile('named')
    class Alerts {
      readonly sent: Array<[string, unknown]> = []
    }

    const Name = token<JobErrorHandler<ErrBase>>('alerts')

    @JobErrorHandler(ErrBase, [Alerts])
    @Named(Name)
    @Profile('named')
    class AlertOnFailure {
      constructor(private readonly alerts: Alerts) {}

      handle(run: ScheduledRun, error: ErrBase): void {
        this.alerts.sent.push([run.name, error])
      }
    }
    void AlertOnFailure

    const err = new ErrBase('boom')

    @ScheduledJobs()
    @Profile('named')
    class Jobs {
      @UseJobErrorHandler(Name)
      @Cron('reports', NEVER_SOON)
      run(): void {
        throw err
      }
    }
    void Jobs

    const { app, scheduler } = await boot('named')
    await app.run()

    await expect(scheduler.trigger('reports')).rejects.toBe(err)

    const { sent } = app.container.get(Alerts)
    expect(sent.map(([name]) => name)).toEqual(['reports'])
    expect(sent[0]![1]).toBe(err)
  })

  it('keeps a handler attached to one job from the other jobs of the class, and gives it the run of the job', async () => {
    const seen: ScheduledRun[] = []

    @JobErrorHandler(Error)
    @Profile('one-job')
    class Attached {
      handle(run: ScheduledRun): void {
        seen.push(run)
      }
    }

    let given: ScheduledRun | undefined

    @ScheduledJobs()
    @Profile('one-job')
    class Jobs {
      @UseJobErrorHandler(Attached)
      @Cron('with', NEVER_SOON)
      with(run: ScheduledRun): void {
        given = run
        throw new ErrBase('with')
      }

      @Cron('without', NEVER_SOON)
      without(): void {
        throw new ErrBase('without')
      }
    }
    void Jobs

    const { app, log, scheduler } = await boot('one-job')
    await app.run()

    await expect(scheduler.trigger('with')).rejects.toBeInstanceOf(ErrBase)
    expect(log.at('error')).toHaveLength(0)
    await expect(scheduler.trigger('without')).rejects.toBeInstanceOf(ErrBase)

    expect(seen).toHaveLength(1)
    expect(seen[0]).toBe(given)
    expect(log.at('error')).toHaveLength(1)
    expect(log.at('error')[0]!.fields.job).toBe('without')
  })

  it('hands a run that shutdown cut short to the handler, with its signal aborted', async () => {
    const aborted: boolean[] = []

    @ScheduledJobs()
    @Profile('shutdown')
    class Jobs {
      @Cron('a', NEVER_SOON)
      run({ signal }: ScheduledRun): Promise<void> {
        return new Promise((_, reject) => {
          signal.addEventListener('abort', () => reject(new ErrBase('cut short')))
        })
      }

      @OnJobError(ErrBase)
      failed(run: ScheduledRun): void {
        aborted.push(run.signal.aborted)
      }
    }
    void Jobs

    const { app, scheduler } = await boot('shutdown')
    // `performance` too: the application measures its shutdown budget with it.
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'],
      now: Date.UTC(2026, 11, 29, 10, 0),
    })
    await app.run()

    const failed = expect(scheduler.trigger('a')).rejects.toBeInstanceOf(ErrBase)
    const closing = app.close()
    await vi.advanceTimersByTimeAsync(8 * Second)
    await failed
    await closing

    expect(aborted).toEqual([true])
  })

  it('takes the reason a signal aborts with for the error it is', async () => {
    const ran: Array<[string, unknown]> = []
    const global = shared('abort-reason', Error, 'application', ran)
    // Not a subclass of `Error` by its constructor, only by its prototype.
    const reason: unknown = AbortSignal.abort().reason

    @ScheduledJobs()
    @Profile('abort-reason')
    class Jobs {
      @Cron('a', NEVER_SOON)
      run(): Promise<void> {
        return Promise.reject(reason)
      }
    }
    void Jobs

    const { app, log, scheduler } = await boot('abort-reason', s => s.errorHandlers(global))
    await app.run()

    await expect(scheduler.trigger('a')).rejects.toBe(reason)

    expect(ran).toHaveLength(1)
    expect(ran[0]![1]).toBe(reason)
    expect(log.at('error')).toHaveLength(0)
  })

  it('logs a thrown value that is not an error, which no handler takes', async () => {
    const ran: Array<[string, unknown]> = []
    const global = shared('string', Error, 'application', ran)

    @ScheduledJobs()
    @Profile('string')
    class Jobs {
      @Cron('a', NEVER_SOON)
      run(): void {
        throw 'boom'
      }
    }
    void Jobs

    const { app, log, scheduler } = await boot('string', s => s.errorHandlers(global))
    await app.run()

    await expect(scheduler.trigger('a')).rejects.toBe('boom')

    expect(ran).toEqual([])
    expect(log.at('error')).toHaveLength(1)
    expect(log.at('error')[0]!.fields.err).toBe('boom')
  })

  it('hands the failure of an added job to the handlers of the application', async () => {
    const ran: Array<[string, unknown]> = []
    const global = shared('added', ErrBase, 'application', ran)
    const err = new ErrBase('boom')

    const { app, log, scheduler } = await boot('added', s => s.errorHandlers(global))
    await app.run()
    scheduler.add('a', NEVER_SOON, () => {
      throw err
    })

    await expect(scheduler.trigger('a')).rejects.toBe(err)

    expect(ran.map(([label]) => label)).toEqual(['application'])
    expect(ran[0]![1]).toBe(err)
    expect(log.at('error')).toHaveLength(0)
  })

  it('applies the handlers a class inherits to the jobs of the subclass', async () => {
    const ran: Array<[string, unknown]> = []
    const attached = shared('inherited', ErrOther, 'attached', ran)
    const own = new ErrBase('own')
    const other = new ErrOther('other')

    @UseJobErrorHandler(attached)
    class Base {
      @OnJobError(ErrBase)
      failed(_run: ScheduledRun, error: ErrBase): void {
        ran.push(['own', error])
      }
    }

    @ScheduledJobs()
    @Profile('inherited')
    class Jobs extends Base {
      @Cron('own', NEVER_SOON)
      first(): void {
        throw own
      }

      @Cron('other', NEVER_SOON)
      second(): void {
        throw other
      }
    }
    void Jobs

    const { app, scheduler } = await boot('inherited')
    await app.run()

    await expect(scheduler.trigger('own')).rejects.toBe(own)
    await expect(scheduler.trigger('other')).rejects.toBe(other)

    expect(ran.map(([label]) => label)).toEqual(['own', 'attached'])
    expect(ran[0]![1]).toBe(own)
    expect(ran[1]![1]).toBe(other)
  })
})

describe('error handlers refusals', () => {
  async function refused(profile: string, configure?: ScheduleConfigurer): Promise<void> {
    const err: unknown = await boot(profile, configure).catch((e: unknown) => e)

    expect(err).toBeInstanceOf(ErrScheduleConfiguration)
    expect(err).toMatchObject({ code: 'ERR_SCHEDULE_CONFIGURATION' })
  }

  function job(profile: string, ...handlers: JobErrorHandlerRef[]): void {
    @UseJobErrorHandler(...handlers)
    @ScheduledJobs()
    @Profile(profile)
    class Jobs {
      @Cron('a', NEVER_SOON)
      run(): void {}
    }
    void Jobs
  }

  it('refuses a handler that is not bound', async () => {
    class Undecorated {
      handle = (): void => {}
    }
    job('unbound', Undecorated)

    await refused('unbound')
  })

  it('refuses a handler without @JobErrorHandler', async () => {
    @Injectable()
    @Profile('untagged')
    class Untagged {
      handle = (): void => {}
    }
    job('untagged', Untagged)

    await refused('untagged')
  })

  it('refuses two handlers of one error in one list', async () => {
    const first = shared('twice', ErrBase, 'first', [])
    const second = shared('twice', ErrBase, 'second', [])

    await refused('twice', s => s.errorHandlers(first, second))
  })

  it('refuses two @OnJobError methods for one error', async () => {
    @ScheduledJobs()
    @Profile('twice-own')
    class Jobs {
      @Cron('a', NEVER_SOON)
      run(): void {}

      @OnJobError(ErrBase)
      first(): void {}

      @OnJobError(ErrOther, ErrBase)
      second(): void {}
    }
    void Jobs

    await refused('twice-own')
  })
})
